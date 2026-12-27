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
import { nextTick } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { computeFormHash } from '@idpass/data-collect-core'
import { createApp, getApp, updateApp } from '@/api'
import { useProgramDraftStore, type EntityForm } from '../programDraft'

vi.mock('@/api', () => ({
  getApp: vi.fn(),
  getApps: vi.fn(),
  createApp: vi.fn(),
  updateApp: vi.fn(),
}))

const V1 = '1.2.3+aaaa1111'

const schema = (...keys: string[]) => ({
  components: keys.map((key) => ({ key, type: 'textfield', input: true })),
})

/** A stored form the way the API returns it: optional metadata is missing, null or empty. */
const storedForm = (overrides: Record<string, unknown> = {}) => ({
  id: 'individual',
  name: 'individual',
  title: 'Individual',
  entityType: 'individual',
  formio: schema('firstName'),
  version: V1,
  ...overrides,
})

const storedConfig = (...entityForms: unknown[]) => ({
  id: 'demo',
  artifactId: 'artifact',
  name: 'Demo',
  description: 'A demo',
  version: '2.0.0',
  entityForms,
  externalSync: { type: 'mock-sync-server', url: 'https://sync.example.org' },
})

const openEditor = async (...forms: unknown[]) => {
  vi.mocked(getApp).mockResolvedValue(storedConfig(...forms))
  const store = useProgramDraftStore()
  await store.initEditDraft('demo')
  await nextTick()
  return store
}

/** What a reload does: a new store that reads the draft back from storage. */
const recoverAfterReload = async () => {
  setActivePinia(createPinia())
  const store = useProgramDraftStore()
  expect(store.loadDraftFromStorage()).toBe(true)
  await nextTick()
  return store
}

const sentConfig = async (api: typeof updateApp | typeof createApp) => {
  const formData = vi.mocked(api).mock.lastCall!.find((arg) => (arg as unknown) instanceof FormData)
  return JSON.parse(await ((formData as FormData).get('config') as Blob).text())
}

const versionAfterEdit = (semver: string, form: Partial<EntityForm>) =>
  `${semver}+${computeFormHash({ entityType: 'individual', ...form }).slice(0, 8)}`

describe('programDraft form versions', () => {
  beforeEach(() => {
    // Test workers can share one localStorage, so clearing the real one would disturb other specs.
    const stored = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    })
    vi.clearAllMocks()
    setActivePinia(createPinia())
  })

  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['missing', {}],
    ['null', { dependsOn: null, nameField: null }],
    ['empty', { dependsOn: '', nameField: '' }],
    ['a stale hash', { formHash: 'written-by-something-else' }],
  ])('does not count an untouched form as changed when its metadata is %s', async (_label, metadata) => {
    const store = await openEditor(storedForm(metadata))

    expect(store.changedFormVersions).toEqual([])
    expect(await store.submit()).toBe(true)

    const sent = await sentConfig(updateApp)
    expect(sent.version).toBe('2.0.0')
    expect(sent.entityForms[0].version).toBe(V1)
    expect(sent.entityForms[0]).not.toHaveProperty('nameField')
    expect(sent.entityForms[0]).not.toHaveProperty('dependsOn')
  })

  it('sends the version that the review step previews', async () => {
    const store = await openEditor(storedForm(), storedForm({ id: 'visit', name: 'visit', title: 'Visit' }))
    const formio = schema('firstName', 'lastName')
    store.updateEntityForm(0, { formio })
    store.versionBumpLevel = 'minor'

    const newVersion = versionAfterEdit('1.3.0', { formio })
    expect(store.changedFormVersions).toMatchObject([
      { name: 'individual', title: 'Individual', oldVersion: V1, newVersion },
    ])
    await store.submit()

    const sent = await sentConfig(updateApp)
    expect(sent.version).toBe('2.1.0')
    expect(sent.entityForms.map((form: EntityForm) => form.version)).toEqual([newVersion, V1])
    expect(sent.entityForms[0].formHash).toBe(computeFormHash(sent.entityForms[0]))
  })

  it('bumps when only the metadata of a form changes', async () => {
    const store = await openEditor(storedForm())
    store.updateEntityForm(0, { nameField: 'firstName' })

    expect(store.changedFormVersions).toHaveLength(1)
  })

  it('counts a form saved before versioning as 1.0.0', async () => {
    const store = await openEditor(storedForm({ version: undefined }))
    const formio = schema('lastName')
    store.updateEntityForm(0, { formio })

    expect(store.changedFormVersions).toMatchObject([
      { oldVersion: '1.0.0', newVersion: versionAfterEdit('1.0.1', { formio }) },
    ])
  })

  it('continues from the stored version when a form is imported again', async () => {
    const store = await openEditor(storedForm())
    const formio = schema('imported')
    store.importFromOpenSppSpec({ entityForms: [{ name: 'individual', title: 'Individual', formio }] })
    store.updateEntityForm(0, { entityType: 'individual' })

    expect(store.changedFormVersions).toMatchObject([
      { oldVersion: V1, newVersion: versionAfterEdit('1.2.4', { formio }) },
    ])
  })

  it('still detects the change after the draft is recovered', async () => {
    const store = await openEditor(storedForm())
    const formio = schema('firstName', 'lastName')
    store.updateEntityForm(0, { formio })
    await nextTick()
    store.versionBumpLevel = 'major'
    await nextTick()

    // Recovering saves the draft again, so a second reload has to work too.
    await recoverAfterReload()
    const recovered = await recoverAfterReload()

    expect(recovered.versionBumpLevel).toBe('major')
    expect(recovered.changedFormVersions).toMatchObject([
      { oldVersion: V1, newVersion: versionAfterEdit('2.0.0', { formio }) },
    ])
    await recovered.submit()
    expect((await sentConfig(updateApp)).version).toBe('3.0.0')
  })

  describe('when the stored program may have changed', () => {
    const edited = schema('firstName', 'lastName')

    /** A draft with an edited form, saved the way releases before form versioning saved it. */
    const oldDraft = async (stored = storedConfig(storedForm({ version: undefined }))) => {
      vi.mocked(getApp).mockResolvedValue(stored)
      const store = useProgramDraftStore()
      await store.initEditDraft('demo')
      store.updateEntityForm(0, { formio: edited })
      await nextTick()
      const { id, mode, lastSaved } = JSON.parse(localStorage.getItem('program-draft-meta')!)
      localStorage.setItem('program-draft-meta', JSON.stringify({ id, mode, lastSaved }))
    }

    it('gives the edited form of an old draft the next version once the user agrees', async () => {
      await oldDraft()

      const store = await recoverAfterReload()
      await flushPromises()

      const newVersion = versionAfterEdit('1.0.1', { formio: edited })
      expect(store.draft.entityForms[0].formio).toEqual(edited)
      expect(store.changedFormVersions).toMatchObject([{ oldVersion: '1.0.0', newVersion }])
      expect(store.conflict).toMatchObject({ changedSinceDraft: false, differences: ['Form "individual"'] })
      expect(await store.submit()).toBe(false)
      expect(updateApp).not.toHaveBeenCalled()

      store.acceptConflict()
      expect(await store.submit()).toBe(true)
      const sent = await sentConfig(updateApp)
      expect(sent.version).toBe('2.0.1')
      expect(sent.entityForms[0]).toMatchObject({ version: newVersion, formio: edited })
    })

    it('still asks after a second reload, because nobody agreed yet', async () => {
      await oldDraft()
      await recoverAfterReload()
      await flushPromises()

      const store = await recoverAfterReload()
      await flushPromises()

      expect(store.conflict).not.toBeNull()
    })

    it('does not ask when an old draft has no changes', async () => {
      await oldDraft()
      const same = storedConfig(storedForm({ formio: edited, version: V1 }))
      vi.mocked(getApp).mockResolvedValue(same)

      const store = await recoverAfterReload()

      expect(await store.submit()).toBe(true)
      expect((await sentConfig(updateApp)).entityForms[0].version).toBe(V1)
    })

    it('blocks saving while the stored program is unknown, and works after a retry', async () => {
      await oldDraft()
      let goOffline = () => {}
      vi.mocked(getApp).mockImplementation(
        () => new Promise((_resolve, reject) => (goOffline = () => reject(new Error('offline')))),
      )
      const store = await recoverAfterReload()
      expect(store.storedProgramStatus).toBe('checking')
      goOffline()
      await flushPromises()
      vi.mocked(getApp).mockRejectedValue(new Error('offline'))

      expect(store.storedProgramStatus).toBe('failed')
      expect(await store.submit()).toBe(false)
      expect(updateApp).not.toHaveBeenCalled()
      expect(store.draft.entityForms[0].formio).toEqual(edited)

      vi.mocked(getApp).mockResolvedValue(storedConfig(storedForm({ version: undefined })))
      await store.checkStoredProgram()
      store.acceptConflict()
      expect(await store.submit()).toBe(true)
    })

    it.each([
      ['while the editor stays open', false],
      ['before the draft is recovered', true],
    ])('does not silently replace what somebody else saved %s', async (_label, reload) => {
      let store = await openEditor(storedForm(), storedForm({ id: 'visit', name: 'visit', title: 'Visit' }))
      store.updateEntityForm(0, { formio: edited })
      await nextTick()

      const theirs = storedForm({ id: 'visit', name: 'visit', title: 'Visit', formio: schema('date'), version: '1.2.4+theirs00' })
      vi.mocked(getApp).mockResolvedValue({ ...storedConfig(storedForm(), theirs), version: '2.0.1' })
      if (reload) store = await recoverAfterReload()

      expect(await store.submit()).toBe(false)
      expect(updateApp).not.toHaveBeenCalled()
      expect(store.conflict).toMatchObject({
        changedSinceDraft: true,
        differences: ['General information', 'Form "individual"', 'Form "visit"'],
      })

      // Agreeing replaces it, under versions that devices accept as newer.
      store.acceptConflict()
      expect(await store.submit()).toBe(true)
      const sent = await sentConfig(updateApp)
      expect(sent.version).toBe('2.0.2')
      expect(sent.entityForms[1].version).toBe(versionAfterEdit('1.2.5', { formio: schema('firstName') }))
    })

    it('sends the stored version of a form that somebody else changed in the same way', async () => {
      const store = await openEditor(storedForm())
      store.updateEntityForm(0, { formio: edited })
      const theirs = storedForm({ formio: edited, version: '1.2.4+same0000' })
      vi.mocked(getApp).mockResolvedValue({ ...storedConfig(theirs), description: 'Changed too' })

      await store.submit()
      store.acceptConflict()
      expect(await store.submit()).toBe(true)

      expect((await sentConfig(updateApp)).entityForms[0].version).toBe('1.2.4+same0000')
    })
  })

  it('asks for a program version it cannot bump instead of sending a lower one', async () => {
    vi.mocked(getApp).mockResolvedValue({ ...storedConfig(storedForm()), version: '1.2.3.4' })
    const store = useProgramDraftStore()
    await store.initEditDraft('demo')
    expect(store.nextProgramVersion).toBe('1.2.3.4')
    store.updateEntityForm(0, { formio: schema('lastName') })

    for (const tooLow of ['1.2.3.4', '1.2.3.3', '1', '1.2.2']) {
      store.draft.version = tooLow
      expect(store.nextProgramVersion).toBeNull()
      expect(await store.submit()).toBe(false)
    }
    expect(updateApp).not.toHaveBeenCalled()

    store.draft.version = '1.2.3.5'
    expect(await store.submit()).toBe(true)
    expect((await sentConfig(updateApp)).version).toBe('1.2.3.5')
  })

  it('leaves versions to the server when a program is copied', async () => {
    vi.mocked(getApp).mockResolvedValue(storedConfig(storedForm()))
    const store = useProgramDraftStore()
    await store.initCopyDraft('demo')
    store.updateEntityForm(0, { formio: schema('lastName') })

    expect(store.changedFormVersions).toEqual([])
    expect(await store.submit()).toBe(true)
    expect((await sentConfig(createApp)).version).toBe('2.0.0')
  })

  it('gives the forms of a copied program a Submit button', async () => {
    const name = { type: 'textfield', key: 'name' }
    vi.mocked(getApp).mockResolvedValue({
      name: 'Registry',
      entityForms: [
        { name: 'person', title: 'Person', formio: { components: [name] } },
        { name: 'empty', title: 'Not designed yet' },
      ],
    })
    const store = useProgramDraftStore()
    await store.initCopyDraft('registry')
    const [person, empty] = store.draft.entityForms
    expect(person.formio).toMatchObject({ components: [name, { type: 'button', action: 'submit' }] })
    expect(empty.formio).toBeUndefined()
  })
})
