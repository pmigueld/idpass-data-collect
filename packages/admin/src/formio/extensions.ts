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

const optionSourceRegistry = new Map<string, FormioOptionSource>()
const registeredCustomValidators = new Set<string>()

/**
 * Register a dynamic option source by key (e.g. Inji credential templates,
 * tenant fields, programs) so edit-form tabs can read fresh options at open time.
 */
export function registerOptionSource(key: string, source: FormioOptionSource): void {
  optionSourceRegistry.set(key, source)
}

export function unregisterOptionSource(key: string): void {
  optionSourceRegistry.delete(key)
}

export function getOptionSourceValues(key: string): FormioOptionItem[] {
  const source = optionSourceRegistry.get(key)
  if (!source) return []
  const items = source()
  return Array.isArray(items) ? items : []
}

export function clearOptionSources(): void {
  optionSourceRegistry.clear()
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
      builder[groupKey] = {
        ...groupConfig,
        components: groupConfig.components ? { ...groupConfig.components } : undefined,
      }
    }
  }

  if (includeComponents || excludeComponents) {
    const activeGroups = new Set<string>([
      ...DEFAULT_PALETTE_GROUPS.filter((g) => builder[g] !== false),
      ...Object.keys(palette.customGroups ?? {}).filter((g) => builder[g] !== false),
    ])

    const allKnownTypes =
      knownComponentTypes ?? Object.keys(((Formio as any).Components?.components as Record<string, unknown>) ?? {})

    for (const group of activeGroups) {
      const existing = builder[group]
      const groupObj: FormioBuilderGroupConfig =
        existing && typeof existing === 'object' ? { ...existing } : {}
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

      groupObj.components = components
      builder[group] = groupObj
    }
  }

  return Object.keys(builder).length > 0 ? { builder } : {}
}

/**
 * Register custom Form.io validators idempotently without clobbering built-in rules.
 */
export function registerCustomValidators(
  validators?: Record<string, FormioCustomValidator>,
  formioTarget: any = Formio,
): void {
  if (!validators) return

  const validatorStore: Record<string, unknown> | undefined =
    formioTarget?.Validator?.validators ??
    formioTarget?.Rules?.validators ??
    formioTarget?.validators

  if (!validatorStore || typeof validatorStore !== 'object') return

  for (const [name, spec] of Object.entries(validators)) {
    const alreadyExists = Object.prototype.hasOwnProperty.call(validatorStore, name)
    if (alreadyExists && !registeredCustomValidators.has(name)) {
      // Never clobber a built-in Form.io validator.
      continue
    }

    validatorStore[name] = {
      key: `validate.${name}`,
      message: (component: unknown) => spec.message || `${String(component)} is invalid`,
      check: (component: unknown, setting: unknown, value: unknown) =>
        spec.check(value, setting, component),
    }
    registeredCustomValidators.add(name)
  }
}

export function resetRegisteredCustomValidators(): void {
  registeredCustomValidators.clear()
}
