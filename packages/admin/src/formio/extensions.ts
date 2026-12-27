/*
 * Licensed to the Association pour la cooperation numerique (ACN) under one
 * or more contributor license agreements. See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership. The ACN licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import { Formio } from '@formio/js'
import type {
  FormioBuilderExtensionConfig,
  FormioBuilderGroupConfig,
  FormioCustomValidator,
  FormioOptionItem,
  FormioOptionSource,
} from './types'

const DEFAULT_PALETTE_GROUPS = ['basic', 'advanced', 'layout', 'data', 'premium'] as const

/**
 * Built-in Form.io v5 / @formio/core validation rule names that custom
 * validators must never clobber.
 */
const BUILTIN_FORMIO_VALIDATORS = new Set([
  'required',
  'min',
  'max',
  'minLength',
  'maxLength',
  'minWords',
  'maxWords',
  'email',
  'url',
  'date',
  'day',
  'json',
  'mask',
  'pattern',
  'custom',
  'customMessage',
  'unique',
  'select',
  'time',
  'minSelectedCount',
  'maxSelectedCount',
  'available',
  'multiple',
  'onlyAvailableItems',
  'strictDateValidation',
  'integer',
  'step',
])

const optionSourceRegistry = new Map<string, FormioOptionSource>()
const scopedOptionSources = new Map<string, Map<string, FormioOptionSource>>()

const customValidatorRegistry = new Map<string, FormioCustomValidator>()
const scopedCustomValidators = new Map<string, Map<string, FormioCustomValidator>>()

// Module lifetime, including builders mounted by separate Vue apps on the same page.
let nextScopeId = 0

export function createBuilderScopeId(): string {
  return `formio-builder-${++nextScopeId}`
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Register a global dynamic option source by key (e.g. Inji credential templates,
 * tenant fields, programs) so edit-form tabs can read fresh options at open time.
 */
export function registerOptionSource(key: string, source: FormioOptionSource): void {
  optionSourceRegistry.set(key, source)
}

export function unregisterOptionSource(key: string): void {
  optionSourceRegistry.delete(key)
}

/**
 * Register per-builder-instance option sources under a unique scope ID so
 * concurrent builders do not clobber each other and unmount cleanup is exact.
 */
export function registerScopedOptionSources(
  scopeId: string,
  sources?: Record<string, FormioOptionSource>,
): void {
  if (!sources || Object.keys(sources).length === 0) {
    scopedOptionSources.delete(scopeId)
    return
  }
  scopedOptionSources.set(scopeId, new Map(Object.entries(sources)))
}

export function unregisterScopedOptionSources(scopeId: string): void {
  scopedOptionSources.delete(scopeId)
}

export function getOptionSourceValues(key: string, scopeId?: string): FormioOptionItem[] {
  const scoped = scopeId ? scopedOptionSources.get(scopeId)?.get(key) : undefined
  const source = scoped ?? optionSourceRegistry.get(key)
  if (!source) return []
  const items = source()
  return Array.isArray(items) ? items.map((item) => ({ ...item })) : []
}

export function clearOptionSources(): void {
  optionSourceRegistry.clear()
  scopedOptionSources.clear()
}

/**
 * Translate a declarative `FormioBuilderExtensionConfig` into the `options`
 * object accepted by `Formio.builder(el, schema, options)`.
 */
export function buildFormioBuilderOptions(
  config?: FormioBuilderExtensionConfig,
  knownComponentTypes?: string[],
): Record<string, unknown> {
  const palette = config?.palette
  if (!palette) return {}

  const builder: Record<string, boolean | FormioBuilderGroupConfig> = {}
  const includeGroups = palette.includeGroups ? new Set(palette.includeGroups) : null
  const excludeGroups = palette.excludeGroups ? new Set(palette.excludeGroups) : null
  const includeComponents = palette.includeComponents ? new Set(palette.includeComponents) : null
  const excludeComponents = palette.excludeComponents ? new Set(palette.excludeComponents) : null

  for (const group of DEFAULT_PALETTE_GROUPS) {
    if ((includeGroups && !includeGroups.has(group)) || excludeGroups?.has(group)) {
      builder[group] = false
    }
  }

  if (palette.customGroups) {
    for (const [groupKey, groupConfig] of Object.entries(palette.customGroups)) {
      if (excludeGroups?.has(groupKey)) {
        builder[groupKey] = false
        continue
      }
      builder[groupKey] = deepClone(groupConfig)
    }
  }

  if (includeComponents || excludeComponents) {
    const activeGroups = new Set<string>([
      ...DEFAULT_PALETTE_GROUPS.filter((g) => builder[g] !== false),
      ...Object.keys(palette.customGroups ?? {}).filter((g) => builder[g] !== false),
    ])

    const allKnownTypes =
      knownComponentTypes ??
      Object.keys(((Formio as any).Components?.components as Record<string, unknown>) ?? {})

    for (const group of activeGroups) {
      const existing = builder[group]
      const groupObj: FormioBuilderGroupConfig =
        existing && typeof existing === 'object' ? deepClone(existing) : {}
      const components: Record<string, boolean | Record<string, unknown>> = {
        ...(groupObj.components ?? {}),
      }

      if (excludeComponents) {
        for (const comp of excludeComponents) {
          components[comp] = false
        }
      }

      if (includeComponents) {
        for (const comp of Object.keys(components)) {
          if (!includeComponents.has(comp)) {
            components[comp] = false
          }
        }
        for (const comp of allKnownTypes) {
          if (!includeComponents.has(comp)) {
            components[comp] = false
          }
        }
      }

      if (Object.keys(components).length > 0) {
        groupObj.components = components
        builder[group] = groupObj
      }
    }
  }

  return Object.keys(builder).length > 0 ? { builder } : {}
}

function getActiveCustomValidators(scopeId?: string): Map<string, FormioCustomValidator> {
  const scoped = scopeId ? scopedCustomValidators.get(scopeId) : undefined
  return scoped ? new Map([...customValidatorRegistry, ...scoped]) : customValidatorRegistry
}

function evaluateCustomValidators(componentInstance: any, data?: any, row?: any): any[] {
  const validateConfig = componentInstance?.component?.validate
  if (!validateConfig || typeof validateConfig !== 'object') {
    return []
  }

  const activeValidators = getActiveCustomValidators(componentInstance.options?.idpassBuilderScope)
  if (activeValidators.size === 0) {
    return []
  }

  const errors: any[] = []
  const key = componentInstance.component?.key
  const value =
    row && key && Object.prototype.hasOwnProperty.call(row, key)
      ? row[key]
      : data && key && Object.prototype.hasOwnProperty.call(data, key)
        ? data[key]
        : componentInstance.validationValue

  for (const [name, spec] of activeValidators.entries()) {
    const setting = validateConfig[name]
    if (setting === undefined || setting === false || setting === null) {
      continue
    }
    const isValid = spec.check(value, setting, componentInstance.component)
    if (!isValid) {
      const label =
        componentInstance.component?.label || componentInstance.component?.key || 'Field'
      errors.push({
        component: componentInstance.component,
        message: spec.message || `${String(label)} is invalid`,
        level: 'error',
        ruleName: name,
        context: {
          component: componentInstance.component,
          value,
          setting,
        },
      })
    }
  }

  return errors
}

function ensureValidateComponentHook(formioTarget: any): void {
  const BaseComponent = formioTarget?.Components?.components?.component
  const proto = BaseComponent?.prototype
  if (!proto || typeof proto.validateComponent !== 'function') {
    return
  }
  if (proto.validateComponent.__idpassCustomValidatorsWrapped) {
    return
  }

  const origValidateComponent = proto.validateComponent
  const wrapped = function (this: any, data: any = null, row: any = null, flags: any = {}) {
    const resolvedData = data || this.rootValue
    const resolvedRow = row || this.data
    const result = origValidateComponent.call(this, data, row, flags)

    if (
      typeof this.shouldSkipValidation === 'function' &&
      this.shouldSkipValidation(resolvedData, resolvedRow, flags)
    ) {
      return result
    }

    const appendCustomErrors = (existingErrors: any[]) => {
      const base = Array.isArray(existingErrors) ? existingErrors : []
      const customErrors = evaluateCustomValidators(this, resolvedData, resolvedRow)
      if (customErrors.length === 0) {
        return base
      }
      const combined = [...base, ...customErrors]
      this._errors = combined
      return combined
    }

    if (result && typeof result.then === 'function') {
      return result.then(appendCustomErrors)
    }
    return appendCustomErrors(result)
  }
  ;(wrapped as any).__idpassCustomValidatorsWrapped = true
  proto.validateComponent = wrapped
}

/**
 * Register global custom Form.io validators idempotently against Form.io v5's
 * `Component.prototype.validateComponent` pipeline without clobbering built-in
 * validation rules.
 */
export function registerCustomValidators(
  validators?: Record<string, FormioCustomValidator>,
  formioTarget: any = Formio,
): void {
  if (!validators) return

  let addedAny = false
  for (const [name, spec] of Object.entries(validators)) {
    if (BUILTIN_FORMIO_VALIDATORS.has(name)) {
      // Never clobber a built-in Form.io validator.
      continue
    }
    customValidatorRegistry.set(name, spec)
    addedAny = true
  }

  if (addedAny) {
    ensureValidateComponentHook(formioTarget)
  }
}

/**
 * Register per-builder-instance custom validators under a unique scope ID so
 * they can be updated or cleaned up on unmount without leaking globally.
 */
export function registerScopedCustomValidators(
  scopeId: string,
  validators?: Record<string, FormioCustomValidator>,
  formioTarget: any = Formio,
): void {
  if (!validators) {
    scopedCustomValidators.delete(scopeId)
    return
  }

  const nextMap = new Map<string, FormioCustomValidator>()
  for (const [name, spec] of Object.entries(validators)) {
    if (BUILTIN_FORMIO_VALIDATORS.has(name)) {
      continue
    }
    nextMap.set(name, spec)
  }

  if (nextMap.size === 0) {
    scopedCustomValidators.delete(scopeId)
    return
  }

  scopedCustomValidators.set(scopeId, nextMap)
  ensureValidateComponentHook(formioTarget)
}

export function unregisterScopedCustomValidators(scopeId: string): void {
  scopedCustomValidators.delete(scopeId)
}

export function resetRegisteredCustomValidators(): void {
  customValidatorRegistry.clear()
  scopedCustomValidators.clear()
}
