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
  unregisterEditFormTab,
} from '../editFormTabs'
import { clearOptionSources, registerOptionSource } from '../extensions'

function makeFakeComponents(): any {
  return {
    components: {
      textfield: {
        editForm: (): any => ({ components: [{ key: 'display', label: 'Display', components: [] }] }),
      },
      number: {
        editForm: (): any => ({ components: [{ key: 'display', label: 'Display', components: [] }] }),
      },
      button: {
        editForm: (): any => ({ components: [{ key: 'display', label: 'Display', components: [] }] }),
      },
    },
  }
}

describe('declarative edit-form tabs', () => {
  afterEach(() => {
    unregisterEditFormTab('customMeta')
    unregisterEditFormTab('textOnly')
    clearOptionSources()
  })

  it('injects tabs by targetTypes and respects excludeTypes', () => {
    const Components = makeFakeComponents()
    registerOptionSource('tenantFields', () => [{ label: 'Village', value: 'village' }])

    registerEditFormTab({
      key: 'customMeta',
      label: 'Metadata',
      weight: 70,
      targetTypes: '*',
      excludeTypes: ['button'],
      build: ({ componentType, getOptions }) => ({
        key: 'customMeta',
        label: 'Metadata',
        weight: 70,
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
      targetTypes: ['textfield'],
      build: () => ({
        key: 'textOnly',
        label: 'Text Only',
        components: [{ type: 'checkbox', key: 'properties.trim' }],
      }),
    })

    applyEditFormTabs(Components)

    const textForm = Components.components.textfield.editForm()
    const numberForm = Components.components.number.editForm()
    const buttonForm = Components.components.button.editForm()

    expect(textForm.components.map((c: any) => c.key)).toEqual(['display', 'customMeta', 'textOnly'])
    expect(textForm.components[1].components[0].data.values).toEqual([
      { label: 'Village', value: 'village' },
    ])

    expect(numberForm.components.map((c: any) => c.key)).toEqual(['display', 'customMeta'])
    expect(buttonForm.components.map((c: any) => c.key)).toEqual(['display'])
  })

  it('is idempotent across repeated applyEditFormTabs calls', () => {
    const Components = makeFakeComponents()
    registerEditFormTab({
      key: 'customMeta',
      label: 'Metadata',
      targetTypes: ['textfield'],
      build: () => ({
        key: 'customMeta',
        label: 'Metadata',
        components: [],
      }),
    })

    applyEditFormTabs(Components)
    applyEditFormTabs(Components)
    applyEditFormTabs(Components)

    const form = Components.components.textfield.editForm()
    const matching = form.components.filter((c: any) => c.key === 'customMeta')
    expect(matching).toHaveLength(1)
    expect(getRegisteredEditFormTabs().some((t) => t.key === 'customMeta')).toBe(true)
  })
})
