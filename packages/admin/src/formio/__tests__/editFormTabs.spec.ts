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
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyEditFormTabs,
  getRegisteredEditFormTabs,
  registerEditFormTab,
  registerScopedEditFormTabs,
  unregisterEditFormTab,
  unregisterScopedEditFormTabs,
} from '../editFormTabs'
import { clearOptionSources, registerOptionSource } from '../extensions'

function makeFakeComponentsWithTabs(): { Components: any; sharedTextEditForm: any } {
  const sharedTextEditForm = {
    components: [
      {
        type: 'tabs',
        key: 'tabs',
        components: [
          { key: 'display', label: 'Display', weight: 0, components: [] },
          { key: 'validation', label: 'Validation', weight: 20, components: [] },
        ],
      },
    ],
  }

  const Components = {
    components: {
      textfield: {
        // Returns the same object reference on every call to verify non-mutation.
        editForm: (): any => sharedTextEditForm,
      },
      number: {
        editForm: (): any => ({
          components: [
            {
              type: 'tabs',
              key: 'tabs',
              components: [{ key: 'display', label: 'Display', weight: 0, components: [] }],
            },
          ],
        }),
      },
      button: {
        editForm: (): any => ({
          components: [
            {
              type: 'tabs',
              key: 'tabs',
              components: [{ key: 'display', label: 'Display', weight: 0, components: [] }],
            },
          ],
        }),
      },
    },
  }

  return { Components, sharedTextEditForm }
}

describe('declarative edit-form tabs', () => {
  afterEach(() => {
    unregisterEditFormTab('customMeta')
    unregisterEditFormTab('textOnly')
    unregisterScopedEditFormTabs('scope-a')
    clearOptionSources()
  })

  it('injects tabs inside the tabs container, respects weight ordering, and does not mutate the original editForm', () => {
    const { Components, sharedTextEditForm } = makeFakeComponentsWithTabs()
    registerOptionSource('tenantFields', () => [{ label: 'Village', value: 'village' }])

    registerEditFormTab({
      key: 'customMeta',
      label: 'Metadata',
      weight: 10,
      targetTypes: '*',
      excludeTypes: ['button'],
      build: ({ componentType, getOptions }) => ({
        key: 'customMeta',
        label: 'Metadata',
        weight: 10,
        components: [
          {
            type: 'select',
            key: `properties.meta_${componentType}`,
            data: { values: getOptions('tenantFields') },
          },
        ],
      }),
    })

    registerEditFormTab({
      key: 'textOnly',
      label: 'Text Only',
      weight: 30,
      targetTypes: ['textfield'],
      build: () => ({
        key: 'textOnly',
        label: 'Text Only',
        weight: 30,
        components: [{ type: 'checkbox', key: 'properties.trim' }],
      }),
    })

    applyEditFormTabs(Components)

    const textForm = Components.components.textfield.editForm()
    const numberForm = Components.components.number.editForm()
    const buttonForm = Components.components.button.editForm()

    // Original editForm object was NOT mutated.
    expect(sharedTextEditForm.components[0].components.map((c: any) => c.key)).toEqual([
      'display',
      'validation',
    ])

    // Injected inside the `tabs` container in weight order: 0, 10, 20, 30.
    const textTabs = textForm.components[0].components
    expect(textTabs.map((c: any) => c.key)).toEqual([
      'display',
      'customMeta',
      'validation',
      'textOnly',
    ])
    expect(textTabs[1].components[0].data.values).toEqual([{ label: 'Village', value: 'village' }])

    expect(numberForm.components[0].components.map((c: any) => c.key)).toEqual([
      'display',
      'customMeta',
    ])
    expect(buttonForm.components[0].components.map((c: any) => c.key)).toEqual(['display'])
  })

  it('is idempotent across repeated applyEditFormTabs calls and cleans up scoped tabs', () => {
    const { Components } = makeFakeComponentsWithTabs()
    registerScopedEditFormTabs('scope-a', [
      {
        key: 'scopedTab',
        label: 'Scoped',
        weight: 50,
        targetTypes: ['textfield'],
        build: () => ({
          key: 'scopedTab',
          label: 'Scoped',
          components: [],
        }),
      },
    ])

    applyEditFormTabs(Components)
    applyEditFormTabs(Components)
    applyEditFormTabs(Components)

    const overrides = { idpassBuilderScope: 'scope-a' }
    const formWithScoped = Components.components.textfield.editForm(overrides)
    const matching = formWithScoped.components[0].components.filter(
      (c: any) => c.key === 'scopedTab',
    )
    expect(matching).toHaveLength(1)
    expect(getRegisteredEditFormTabs('scope-a').some((t) => t.key === 'scopedTab')).toBe(true)
    expect(getRegisteredEditFormTabs().some((t) => t.key === 'scopedTab')).toBe(false)

    unregisterScopedEditFormTabs('scope-a')
    const formAfterCleanup = Components.components.textfield.editForm(overrides)
    expect(
      formAfterCleanup.components[0].components.some((c: any) => c.key === 'scopedTab'),
    ).toBe(false)
  })
})
