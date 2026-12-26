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

import { mount } from '@vue/test-utils'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import InjiCard from '../InjiCard.vue'
import * as api from '@/api'

vi.mock('@/api', () => ({
  updateAppInji: vi.fn(),
}))

const vuetify = createVuetify({ components, directives })

describe('InjiCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
  })

  it('renders summary with issuer and template counts', () => {
    const wrapper = mount(InjiCard, {
      props: {
        appId: 't1',
        modelValue: {
          enabled: true,
          trustedIssuers: [{ issuerId: 'did:web:x', publicKey: { ed25519: 'AAAA' } }],
          credentialTemplates: [
            { id: 'farmer-v1', matchTypes: ['FarmerCredential'], expectedFormat: 'ldp_vc' },
          ],
        },
      },
      global: { plugins: [vuetify] },
      attachTo: document.body,
    })
    expect(wrapper.text()).toContain('Enabled')
    expect(wrapper.text()).toContain('1 trusted issuer')
    expect(wrapper.text()).toContain('1 credential template')
    wrapper.unmount()
  })

  it('PATCHes on save and emits update:modelValue', async () => {
    ;(api.updateAppInji as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: 'success',
    })
    const wrapper = mount(InjiCard, {
      props: {
        appId: 't1',
        modelValue: { enabled: false, trustedIssuers: [], credentialTemplates: [] },
      },
      global: { plugins: [vuetify] },
      attachTo: document.body,
    })
    await wrapper.find('[data-test=edit-btn]').trigger('click')
    await wrapper.vm.$nextTick()
    const enableInput = document.querySelector(
      '[data-test=enable-toggle] input',
    ) as HTMLInputElement
    enableInput.click()
    await wrapper.vm.$nextTick()
    const saveBtn = document.querySelector('[data-test=save-btn]') as HTMLElement
    saveBtn.click()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()
    expect(api.updateAppInji).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ enabled: true }),
    )
    expect(wrapper.emitted('update:modelValue')).toBeTruthy()
    wrapper.unmount()
  })

  it('restores state and does not save on cancel', async () => {
    const wrapper = mount(InjiCard, {
      props: {
        appId: 't1',
        modelValue: { enabled: false, trustedIssuers: [], credentialTemplates: [] },
      },
      global: { plugins: [vuetify] },
      attachTo: document.body,
    })
    await wrapper.find('[data-test=edit-btn]').trigger('click')
    await wrapper.vm.$nextTick()
    const enableInput = document.querySelector(
      '[data-test=enable-toggle] input',
    ) as HTMLInputElement
    enableInput.click()
    await wrapper.vm.$nextTick()
    const cancelBtn = document.querySelector('[data-test=cancel-btn]') as HTMLElement
    cancelBtn.click()
    await wrapper.vm.$nextTick()

    expect(api.updateAppInji).not.toHaveBeenCalled()
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()

    // Reopen and verify the draft was restored to disabled
    await wrapper.find('[data-test=edit-btn]').trigger('click')
    await wrapper.vm.$nextTick()
    const reopenedInput = document.querySelector(
      '[data-test=enable-toggle] input',
    ) as HTMLInputElement
    expect(reopenedInput.checked).toBe(false)
    wrapper.unmount()
  })

  it('does not mutate parent trustedIssuers when adding an issuer and canceling', async () => {
    const modelValue = {
      enabled: true,
      trustedIssuers: [{ issuerId: 'did:web:initial', publicKey: { ed25519: 'AAAA' } }],
      credentialTemplates: [],
    }
    const wrapper = mount(InjiCard, {
      props: { appId: 't1', modelValue },
      global: { plugins: [vuetify] },
      attachTo: document.body,
    })
    await wrapper.find('[data-test=edit-btn]').trigger('click')
    await wrapper.vm.$nextTick()

    const addIssuerBtn = document.querySelector('[data-test=add-issuer-btn]') as HTMLElement
    addIssuerBtn.click()
    await wrapper.vm.$nextTick()
    expect(document.querySelectorAll('[data-test^=issuer-]').length).toBe(2)

    const cancelBtn = document.querySelector('[data-test=cancel-btn]') as HTMLElement
    cancelBtn.click()
    await wrapper.vm.$nextTick()

    expect(modelValue.trustedIssuers).toHaveLength(1)
    expect(modelValue.trustedIssuers[0].issuerId).toBe('did:web:initial')
    expect(api.updateAppInji).not.toHaveBeenCalled()
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
    wrapper.unmount()
  })

  it('shows an error alert and keeps dialog open when updateAppInji rejects', async () => {
    ;(api.updateAppInji as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Invalid inji payload'),
    )
    const wrapper = mount(InjiCard, {
      props: {
        appId: 't1',
        modelValue: { enabled: false, trustedIssuers: [], credentialTemplates: [] },
      },
      global: { plugins: [vuetify] },
      attachTo: document.body,
    })
    await wrapper.find('[data-test=edit-btn]').trigger('click')
    await wrapper.vm.$nextTick()

    const enableInput = document.querySelector(
      '[data-test=enable-toggle] input',
    ) as HTMLInputElement
    enableInput.click()
    await wrapper.vm.$nextTick()

    const saveBtn = document.querySelector('[data-test=save-btn]') as HTMLButtonElement
    saveBtn.click()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(api.updateAppInji).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
    expect(document.body.textContent).toContain('Invalid inji payload')
    const saveBtnAfter = document.querySelector('[data-test=save-btn]') as HTMLButtonElement
    expect(saveBtnAfter).not.toBeNull()
    expect(saveBtnAfter.disabled).toBe(false)
    wrapper.unmount()
  })
})
