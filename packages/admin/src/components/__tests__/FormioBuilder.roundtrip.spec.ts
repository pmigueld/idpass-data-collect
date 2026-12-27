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

import { describe, expect, it, vi } from 'vitest'
import { Formio } from '@formio/js'
import { flushPromises, mount } from '@vue/test-utils'
import fixture from '@/test/fixtures/formio-roundtrip-sample.json'
import FormioBuilder from '../FormioBuilder.vue'

vi.mock('@/formio/loadBuilderAssets', () => ({ loadBuilderAssets: () => {} }))

describe('FormioBuilder schema round-trip with the installed Form.io runtime', () => {
  it('publishes nothing on mount and only the edited field after a settings save', async () => {
    // jsdom loads no scripts, so let the date picker fail instead of waiting for it.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(Formio, 'requireLibrary').mockImplementation(async (name: string) => {
      if (name === 'flatpickr') throw new Error('No scripts in jsdom')
    })
    const builderSpy = vi.spyOn(Formio, 'builder')
    const wrapper = mount(FormioBuilder, {
      attachTo: document.body,
      props: { modelValue: structuredClone(fixture) },
    })
    await vi.waitFor(() => expect(wrapper.emitted('update:busy')!.at(-1)).toEqual([false]), {
      timeout: 10_000,
    })
    // Form.io emits its own change events on a timer after rendering.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()

    const builder = await builderSpy.mock.results[0].value
    await wrapper.get('.formarea [ref="editComponent"]').trigger('click')
    await vi.waitFor(() => expect(builder.editForm.data.key).toBe('firstName'), { timeout: 10_000 })
    builder.editForm.getComponent('label').setValue('Given name')
    document.querySelector<HTMLElement>('.formio-dialog [ref="saveButton"]')!.click()
    await vi.waitFor(() => expect(wrapper.emitted('update:modelValue')).toHaveLength(1), {
      timeout: 10_000,
    })
    await flushPromises()

    const [published] = wrapper.emitted('update:modelValue')![0] as [typeof fixture]
    expect(published.display).toBe('form')
    expect(published.components).toHaveLength(fixture.components.length)
    published.components.forEach((component, index) => {
      const original = fixture.components[index]
      const { type, key, label, validate, data } = component
      expect({ type, key, label, validate: { ...validate }, values: data?.values }).toEqual({
        type: original.type,
        key: original.key,
        label: index === 0 ? 'Given name' : (original.label ?? label),
        validate: { ...validate, ...original.validate },
        values: original.data?.values,
      })
    })
    wrapper.unmount()
    vi.restoreAllMocks()
  }, 30_000)
})
