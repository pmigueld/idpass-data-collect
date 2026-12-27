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

import { Formio } from '@formio/js'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getOptionSourceValues } from '@/formio/extensions'
import { getRegisteredEditFormTabs } from '@/formio/editFormTabs'
import type { FormioBuilderExtensionConfig } from '@/formio/types'
import FormioBuilder from '../FormioBuilder.vue'

vi.mock('@/formio/loadBuilderAssets', () => ({ loadBuilderAssets: () => {} }))

const schema = (label: string) => ({
  components: [
    {
      type: 'textfield',
      key: 'name',
      label,
      input: true,
      validate: { shared: true, onlyA: true, onlyB: true },
    },
    { type: 'button', key: 'submit', label: 'Submit', action: 'submit', input: true },
  ],
})

const template = (id: string) => ({
  id,
  matchTypes: ['FarmerCredential'],
  expectedFormat: 'ldp_vc' as const,
})

function extensions(id: string): FormioBuilderExtensionConfig {
  return {
    validators: {
      shared: { message: 'Shared ' + id, check: () => false },
      ['only' + id]: { message: 'Only ' + id, check: () => false },
    },
    optionSources: { programs: () => [{ label: 'Program ' + id, value: id }] },
    editFormTabs: [
      {
        key: 'metadata',
        label: 'Metadata',
        targetTypes: ['textfield'],
        build: ({ getOptions }) => ({
          key: 'metadata',
          label: id + ' ' + getOptions('programs')[0]?.label,
          components: [{ type: 'textfield', key: 'properties.custom', label: 'Custom' }],
        }),
      },
    ],
  }
}

async function mountBuilder(id: string) {
  const spy = vi.spyOn(Formio, 'builder')
  const wrapper = mount(FormioBuilder, {
    attachTo: document.body,
    props: {
      modelValue: schema(id),
      credentialTemplates: [template('credential-' + id)],
      options: extensions(id),
    },
  })
  await flushPromises()
  const builder = await spy.mock.results.at(-1)!.value
  spy.mockRestore()
  await flushPromises()
  const scope = builder.options.idpassBuilderScope
  const field = builder.webform.getComponent('name')
  const errors = () => field.validateComponent().map((e: { message: string }) => e.message)

  async function checkDialog(credential = 'credential-' + id) {
    await wrapper.get('[ref="editComponent"]').trigger('click')
    await flushPromises()
    const tabs = Array.from(document.querySelectorAll('.formio-dialog .nav-link'), (el) =>
      el.textContent?.trim(),
    )
    expect(tabs.filter((label) => label?.includes('Program'))).toEqual([id + ' Program ' + id])
    expect(tabs).toContain('Inji Verification')
    expect(builder.editForm.getComponent('properties.injiTemplate').component.data.values).toEqual([
      { label: credential, value: credential },
    ])
    builder.dialog.close()
    await flushPromises()
  }

  return { wrapper, scope, errors, checkDialog }
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('FormioBuilder with the installed Form.io runtime', () => {
  it.each([0, 1])(
    'isolates two dialogs and validators when unmounting builder %i first',
    async (first) => {
      const builders = [await mountBuilder('A'), await mountBuilder('B')]
      const [a, b] = builders
      try {
        expect(a.scope).not.toBe(b.scope)
        expect(a.errors()).toEqual(['Shared A', 'Only A'])
        expect(b.errors()).toEqual(['Shared B', 'Only B'])
        await a.checkDialog()
        await b.checkDialog()
        expect(getOptionSourceValues('programs')).toEqual([])
        expect(getOptionSourceValues('injiCredentialTemplates')).toEqual([])
        const removed = builders[first]
        const survivor = builders[1 - first]
        removed.wrapper.unmount()
        expect(getOptionSourceValues('programs', removed.scope)).toEqual([])
        expect(getRegisteredEditFormTabs(removed.scope).some((t) => t.key === 'metadata')).toBe(
          false,
        )
        await survivor.wrapper.setProps({ credentialTemplates: [template('updated')] })
        await survivor.checkDialog('updated')
        expect(survivor.errors()).toEqual(
          first === 0 ? ['Shared B', 'Only B'] : ['Shared A', 'Only A'],
        )
      } finally {
        for (const { wrapper } of builders) {
          if (wrapper.exists()) wrapper.unmount()
        }
      }

      for (const { scope } of builders) {
        expect(getOptionSourceValues('programs', scope)).toEqual([])
        expect(getOptionSourceValues('injiCredentialTemplates', scope)).toEqual([])
        expect(getRegisteredEditFormTabs(scope).some((t) => t.key === 'metadata')).toBe(false)
        const form = await Formio.createForm(document.createElement('div'), schema('After'), {
          idpassBuilderScope: scope,
        })
        expect(form.checkValidity(null, true)).toBe(true)
        form.destroy()
      }
    },
    15000,
  )

  it('restores the last accepted design after a stale write and ignores delayed submission changes', async () => {
    const spy = vi.spyOn(Formio, 'builder')
    const updates: object[] = []
    const initial = schema('Initial')
    const wrapper = mount(FormioBuilder, {
      attachTo: document.body,
      props: {
        modelValue: initial,
        'onUpdate:modelValue': (value: object) => {
          updates.push(value)
          void wrapper.setProps({ modelValue: value })
        },
      },
    })
    const timerTurn = async () => {
      await flushPromises()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await flushPromises()
    }
    try {
      await timerTurn()
      await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
      const editor = wrapper.get('textarea')
      const accepted = schema('Accepted')
      await editor.setValue(JSON.stringify(accepted))
      await timerTurn()
      expect(updates).toEqual([accepted])
      const builder = await spy.mock.results.at(-1)!.value
      expect(builder.form.components[0].label).toBe('Accepted')

      // Begin loading the draft, then invalidate it before it finishes.
      const valid = editor.setValue(JSON.stringify(schema('Stale')))
      await Promise.resolve()
      expect(spy).toHaveBeenCalledTimes(3)
      await editor.setValue('{')
      await valid
      await timerTurn()
      expect(wrapper.get('[data-testid="builder-json-error"]').text()).not.toBe('')
      expect(updates).toEqual([accepted])
      expect(wrapper.props('modelValue')).toEqual(accepted)
      expect(spy).toHaveBeenCalledTimes(3)
      await wrapper.get('[data-testid="builder-mode-design"]').trigger('click')
      expect(wrapper.get('.formio-builder-host .formarea label').text()).toBe('Accepted')
      await wrapper.get('[data-testid="builder-mode-preview"]').trigger('click')
      await timerTurn()
      expect(wrapper.get('.formio-renderer-host label').text()).toBe('Accepted')
      await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
      expect(JSON.parse(wrapper.get('textarea').element.value)).toEqual(accepted)
      expect(updates).toEqual([accepted])
    } finally {
      wrapper.unmount()
    }
  })
})
