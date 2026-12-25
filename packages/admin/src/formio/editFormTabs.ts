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

/**
 * Register a declarative custom edit-form tab to be injected into matching
 * Form.io component settings dialogs. Re-registering the same `key` updates
 * the spec without creating duplicate tabs.
 */
export function registerEditFormTab(tabSpec: EditFormTabSpec): void {
  registeredTabs.set(tabSpec.key, tabSpec)
}

export function unregisterEditFormTab(key: string): void {
  registeredTabs.delete(key)
}

export function getRegisteredEditFormTabs(): EditFormTabSpec[] {
  return Array.from(registeredTabs.values())
}

export function clearEditFormTabs(): void {
  registeredTabs.clear()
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

/**
 * Wrap each registered Form.io component's static `editForm` once so it
 * dynamically appends all matching tabs from the registry. Idempotent across
 * repeated calls and builder remounts.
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
    if (!Comp || typeof Comp.editForm !== 'function' || (Comp.editForm as any).__idpassTabsWrapped) {
      continue
    }

    const orig = Comp.editForm
    const wrapped = function (this: unknown, ...args: any[]) {
      const form = orig.apply(this, args)
      if (!form || !Array.isArray(form.components)) {
        return form
      }

      for (const spec of registeredTabs.values()) {
        if (!matchesComponentType(spec, name)) continue
        if (form.components.some((c: any) => c && c.key === spec.key)) continue

        const built = spec.build({
          componentType: name,
          getOptions: getOptionSourceValues,
        })

        form.components.push({
          ...built,
          key: built.key || spec.key,
          label: built.label || spec.label,
          weight: built.weight ?? spec.weight,
        })
      }

      return form
    }
    ;(wrapped as any).__idpassTabsWrapped = true
    Comp.editForm = wrapped
  }
}
