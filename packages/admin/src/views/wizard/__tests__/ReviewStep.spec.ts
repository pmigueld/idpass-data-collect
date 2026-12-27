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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { AxiosError, AxiosHeaders } from 'axios'
import ReviewStep from '../ReviewStep.vue'
import { createApp, getApp, getApps, updateApp } from '@/api'
import { useProgramDraftStore } from '@/stores/programDraft'
import { useSnackBarStore } from '@/stores/snackBar'

const push = vi.fn()

vi.mock('@/api', () => ({ getApp: vi.fn(), getApps: vi.fn(), createApp: vi.fn(), updateApp: vi.fn() }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))

const stored = (extra: Record<string, unknown> = {}) => ({
  id: 'demo',
  artifactId: 'artifact',
  name: 'Demo',
  description: 'A demo',
  version: '1',
  entityForms: [
    { id: 'person', name: 'person', title: 'Person', entityType: 'individual', formio: { components: [] } },
  ],
  externalSync: { type: 'mock', url: 'https://sync.example.org' },
  ...extra,
})

const refusedWith = (data: unknown) =>
  new AxiosError('Request failed with status code 400', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 400,
    statusText: 'Bad Request',
    data,
    headers: {},
    config: { headers: new AxiosHeaders() },
  })

describe('ReviewStep', () => {
  beforeEach(() => {
    // Test workers can share one localStorage, so clearing the real one would disturb other specs.
    const items = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    })
    vi.clearAllMocks()
    setActivePinia(createPinia())
    vi.mocked(getApp).mockResolvedValue(stored())
    vi.mocked(updateApp).mockResolvedValue({ status: 'success', artifactId: 'artifact' })
  })

  afterEach(() => vi.unstubAllGlobals())

  /** The review step for a program whose form was edited. */
  const reviewEditedProgram = async () => {
    const draft = useProgramDraftStore()
    await draft.initEditDraft('demo')
    draft.updateEntityForm(0, { formio: { components: [{ type: 'textfield', key: 'name' }] } })
    const wrapper = mount(ReviewStep)
    await flushPromises()
    const saveButton = () => wrapper.get('[data-testid="save-program"]')
    const clickSave = async () => {
      await saveButton().trigger('click')
      await flushPromises()
    }
    return { draft, wrapper, saveButton, clickSave }
  }

  it.each([
    ['error', { error: "Form 'person' changed without bumping version" }],
    ['message', { success: false, message: "Form 'person' changed without bumping version" }],
  ])('shows the reason that the server gives as %s', async (_field, body) => {
    const { clickSave } = await reviewEditedProgram()
    vi.mocked(updateApp).mockRejectedValue(refusedWith(body))

    await clickSave()

    expect(useSnackBarStore().snackbarText).toBe("Form 'person' changed without bumping version")
    expect(push).not.toHaveBeenCalled()
  })

  it('offers a retry when the stored program cannot be loaded', async () => {
    const { wrapper, saveButton, clickSave } = await reviewEditedProgram()
    vi.mocked(getApp).mockRejectedValue(new Error('offline'))
    await clickSave()

    expect(updateApp).not.toHaveBeenCalled()
    expect(saveButton().attributes('disabled')).toBeDefined()

    vi.mocked(getApp).mockResolvedValue(stored())
    await wrapper.get('[data-testid="stored-program-failed"] button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="stored-program-failed"]').exists()).toBe(false)
    await clickSave()

    expect(updateApp).toHaveBeenCalledTimes(1)
  })

  it('names what a save would replace, and saves only after the user agrees', async () => {
    const { wrapper, saveButton, clickSave } = await reviewEditedProgram()
    vi.mocked(getApp).mockResolvedValue(stored({ description: 'Changed by somebody else' }))
    await clickSave()

    const conflict = wrapper.get('[data-testid="stored-program-conflict"]')
    expect(conflict.findAll('li').map((item) => item.text())).toEqual(['General information', 'Form "person"'])
    expect(saveButton().attributes('disabled')).toBeDefined()
    expect(updateApp).not.toHaveBeenCalled()

    await conflict.get('button').trigger('click')
    await clickSave()

    expect(updateApp).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith('/')
  })

  it('leads to the version field when the program version cannot be bumped', async () => {
    vi.mocked(getApp).mockResolvedValue(stored({ version: '1.2.3.4' }))
    const { wrapper, saveButton } = await reviewEditedProgram()

    expect(saveButton().attributes('disabled')).toBeDefined()
    await wrapper.get('[data-testid="program-version-needed"] button').trigger('click')
    expect(push).toHaveBeenCalledWith({ name: 'wizard-general' })
  })

  it('passes on what the server warns about after saving over an existing program', async () => {
    const draft = useProgramDraftStore()
    await draft.initCopyDraft('demo')
    vi.mocked(getApps).mockResolvedValue({ data: [] } as never)
    vi.mocked(createApp).mockResolvedValue({
      status: 'success',
      artifactId: 'artifact',
      warnings: ['Devices will not accept the update.'],
    })
    const wrapper = mount(ReviewStep)
    await flushPromises()

    await wrapper.get('[data-testid="save-program"]').trigger('click')
    await flushPromises()

    const snackBar = useSnackBarStore()
    expect(snackBar.snackbarText).toContain('Devices will not accept the update.')
    expect(snackBar.snackbarColor).toBe('warning')
  })
})
