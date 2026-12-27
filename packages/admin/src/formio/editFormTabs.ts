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
import { getOptionSourceValues } from './extensions'
import type { EditFormTabSpec } from './types'

const registeredTabs = new Map<string, EditFormTabSpec>()
const scopedTabs = new Map<string, EditFormTabSpec[]>()

/**
 * Register a global declarative custom edit-form tab to be injected into
 * matching Form.io component settings dialogs. Re-registering the same `key`
 * updates the spec without creating duplicate tabs.
 */
export function registerEditFormTab(tabSpec: EditFormTabSpec): void {
  registeredTabs.set(tabSpec.key, tabSpec)
}

export function unregisterEditFormTab(key: string): void {
  registeredTabs.delete(key)
}

/**
 * Register per-builder-instance edit-form tabs under a unique scope ID so they
 * can be updated or cleaned up on unmount without leaking across builders.
 */
export function registerScopedEditFormTabs(scopeId: string, tabs: EditFormTabSpec[]): void {
  if (tabs.length === 0) {
    scopedTabs.delete(scopeId)
    return
  }
  scopedTabs.set(scopeId, [...tabs])
}

export function unregisterScopedEditFormTabs(scopeId: string): void {
  scopedTabs.delete(scopeId)
}

export function getRegisteredEditFormTabs(scopeId?: string): EditFormTabSpec[] {
  const merged = new Map<string, EditFormTabSpec>(registeredTabs)
  const scoped = scopeId ? scopedTabs.get(scopeId) : undefined
  for (const tab of scoped ?? []) {
    merged.set(tab.key, tab)
  }
  return Array.from(merged.values())
}

// WebformBuilder passes a clone of options.editForm[type] to the static
// editForm method. Carry only the scope through it, so lookups stay live.
export function scopedEditFormOverrides(Components: any, scopeId: string) {
  return Object.fromEntries(
    Object.keys(Components.components).map((type) => [type, { idpassBuilderScope: scopeId }]),
  )
}

export function clearEditFormTabs(): void {
  registeredTabs.clear()
  scopedTabs.clear()
}

function matchesComponentType(spec: EditFormTabSpec, componentType: string): boolean {
  if (spec.excludeTypes?.includes(componentType)) {
    return false
  }
  if (!spec.targetTypes || spec.targetTypes === '*') {
    return true
  }
  return spec.targetTypes.includes(componentType)
}

function sortTabsByWeight(tabs: any[]): any[] {
  return tabs
    .map((tab, index) => ({ tab, index }))
    .sort((a, b) => {
      const wa = typeof a.tab?.weight === 'number' ? a.tab.weight : 0
      const wb = typeof b.tab?.weight === 'number' ? b.tab.weight : 0
      if (wa !== wb) return wa - wb
      return a.index - b.index
    })
    .map((entry) => entry.tab)
}

/**
 * Wrap each registered Form.io component's static `editForm` once so it
 * dynamically appends all matching tabs from the registry into the `tabs`
 * container (without mutating the object returned by the original `editForm`).
 * Idempotent across repeated calls and builder remounts.
 */
export function applyEditFormTabs(Components: any, extraTabs?: EditFormTabSpec[]): void {
  if (extraTabs) {
    for (const tab of extraTabs) {
      registerEditFormTab(tab)
    }
  }

  const comps = Components?.components || {}
  for (const name of Object.keys(comps)) {
    const Comp = comps[name]
    if (!Comp || typeof Comp.editForm !== 'function') {
      continue
    }
    const hasOwnEditForm = Object.prototype.hasOwnProperty.call(Comp, 'editForm')
    if (hasOwnEditForm && (Comp.editForm as any).__idpassTabsWrapped) {
      continue
    }

    const orig = (Comp.editForm as any).__idpassOrigEditForm ?? Comp.editForm
    const wrapped = function (this: unknown, ...args: any[]) {
      const scopeId = args[0]?.idpassBuilderScope
      // The scope marker is internal and must never enter the edit schema.
      const form = orig.apply(this, scopeId ? args.slice(1) : args)
      if (!form || !Array.isArray(form.components)) {
        return form
      }

      const activeSpecs = getRegisteredEditFormTabs(scopeId).filter((spec) =>
        matchesComponentType(spec, name),
      )
      if (activeSpecs.length === 0) {
        return form
      }

      const tabsIndex = form.components.findIndex(
        (c: any) => c && c.type === 'tabs' && Array.isArray(c.components),
      )

      const existingContainer: any[] =
        tabsIndex >= 0 ? form.components[tabsIndex].components : form.components

      const toAdd: any[] = []
      for (const spec of activeSpecs) {
        if (existingContainer.some((c: any) => c && c.key === spec.key)) continue
        const built = spec.build({
          componentType: name,
          getOptions: (key) => getOptionSourceValues(key, scopeId),
        })
        toAdd.push({
          ...built,
          key: built.key || spec.key,
          label: built.label || spec.label,
          weight: built.weight ?? spec.weight ?? 0,
        })
      }

      if (toAdd.length === 0) {
        return form
      }

      const nextTabs = sortTabsByWeight([...existingContainer, ...toAdd])

      if (tabsIndex >= 0) {
        const nextComponents = [...form.components]
        nextComponents[tabsIndex] = {
          ...form.components[tabsIndex],
          components: nextTabs,
        }
        return {
          ...form,
          components: nextComponents,
        }
      }

      return {
        ...form,
        components: nextTabs,
      }
    }
    ;(wrapped as any).__idpassTabsWrapped = true
    ;(wrapped as any).__idpassOrigEditForm = orig
    Comp.editForm = wrapped
  }
}
