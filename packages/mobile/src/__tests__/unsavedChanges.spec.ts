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

import { ref } from 'vue'
import { Formio } from '@formio/js'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/store', async () => (await import('./helpers/fakeData')).storeModule)
vi.mock('@/database', async () => (await import('./helpers/fakeData')).databaseModule)
vi.mock('@idpass/data-collect-core', async () => (await import('./helpers/fakeData')).coreModule)
vi.mock('@/services/AppLockService', () => ({
  AppLockService: { init: vi.fn(async () => {}), locked: ref(false), resetInactivityTimer: vi.fn() },
}))
vi.mock('@/components/Claim169ScannerOverlay.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/InjiVerifyOverlay.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/LockScreen.vue', () => ({ default: { render: () => null } }))

import { registerCustomComponents } from '@/formio'
import { useInjiVerification } from '@/composables/useInjiVerification'
import { Claim169ScannerService } from '@/services/Claim169ScannerService'
import { PROGRAM_A, addRecord, resetFakeData, storeModule } from './helpers/fakeData'
import { mountApp, press, unmountApps } from './helpers/mountApp'

/** The forms here are rendered by Form.io itself, which decides what counts as a user's change. */
const FORM = {
  display: 'form',
  components: [
    { type: 'textfield', key: 'name', label: 'Name', input: true },
    { type: 'textfield', key: 'village', label: 'Village', input: true, defaultValue: 'Unknown' },
    { type: 'textfield', key: 'greeting', label: 'Greeting', input: true, calculateValue: "value = 'Hello ' + (data.name || 'nobody')" },
    {
      type: 'radio', key: 'gender', label: 'Gender', input: true,
      values: [{ label: 'Male', value: 'Male' }, { label: 'Female', value: 'Female' }],
      properties: { injiTemplate: 'id-card', injiClaimPath: '$.gender' },
    },
    {
      type: 'select', key: 'status', label: 'Status', input: true, widget: 'html5',
      data: { values: [{ label: 'Active', value: 'active' }, { label: 'Moved', value: 'moved' }] },
    },
    { type: 'textfield', key: 'movedTo', label: 'Moved to', input: true, conditional: { show: true, when: 'status', eq: 'moved' } },
    { type: 'textfield', key: 'phones', label: 'Phones', input: true, multiple: true },
    { type: 'textfield', key: 'openedOn', label: 'Opened on', input: true, calculateValue: 'value = document.title' },
    { type: 'datagrid', key: 'members', label: 'Members', input: true, components: [{ type: 'textfield', key: 'member', label: 'Member', input: true }] },
    { type: 'biometricCapture', key: 'prints', label: 'Prints', input: true },
    { type: 'claim169Scanner', key: 'identity', label: 'Identity', input: true },
    { type: 'button', key: 'submit', label: 'Submit', action: 'submit', input: true },
  ],
}

const LIST = `/app/${PROGRAM_A}/household`
const DETAIL = `${LIST}/h1/detail`
const EDIT = `${LIST}/h1/edit`
const NEW = `${LIST}/new`

const field = (key: string) => document.querySelector<HTMLInputElement>(`input[name="data[${key}]"]`)
const click = (selector: string) => document.querySelector<HTMLElement>(selector)!.click()
const type = (key: string, value: string) => {
  const input = field(key)!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
type OpenForm = { emit: (name: string, value: unknown) => void; triggerChange: (flags: object) => void }
const openForms = () => Object.values((Formio as unknown as { forms: Record<string, OpenForm> }).forms)
const checkedGender = () => document.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value

/** Form.io reports changes on a 100ms debounce, so give it time to report everything it will. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

const openForm = async (path: string, greeting: string) => {
  const app = await mountApp(path)
  await vi.waitFor(() => expect(field('greeting')?.value).toBe(greeting), 5000)
  await settle()
  return app
}

const openedFrom = (back: string | null) =>
  vi.spyOn(window.history, 'state', 'get').mockReturnValue({ back })

describe('unsaved form changes', { timeout: 20000 }, () => {
  let confirm: ReturnType<typeof vi.spyOn>

  beforeAll(() => registerCustomComponents())

  beforeEach(async () => {
    resetFakeData(FORM)
    await addRecord(PROGRAM_A, 'h1', { name: 'Alice', village: 'Riverside', gender: 'Male', status: 'active', movedTo: 'Hilltop', phones: ['111', '222'], members: [{ member: 'Ben' }] })
    window.confirm = () => false
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  })

  afterEach(() => {
    unmountApps()
    vi.restoreAllMocks()
  })

  it.each([
    ['a saved record', EDIT, 'Hello Alice'],
    ['a new form with defaults and calculated values', NEW, 'Hello nobody'],
  ])('lets the user leave %s they only looked at', async (_what, path, greeting) => {
    const app = await openForm(path, greeting)

    await app.router.push('/tools')

    expect(confirm).not.toHaveBeenCalled()
    expect(app.path()).toBe('/tools')
  })

  it.each([
    ['a saved record', EDIT, 'Hello Alice'],
    ['a new form', NEW, 'Hello nobody'],
  ])('asks before discarding what was typed in %s', async (_what, path, greeting) => {
    const app = await openForm(path, greeting)
    type('name', 'Alicia')
    await settle()

    await app.router.push('/tools')
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(app.path()).toBe(path)
    expect(field('name')?.value).toBe('Alicia')

    confirm.mockReturnValue(true)
    await app.router.push('/tools')
    expect(app.path()).toBe('/tools')
  })

  it.each([
    ['removing the only row of a grid', () => click('.formio-component-members .formio-button-remove-row')],
    ['skipping a fingerprint', () => click('[data-action="skip"]')],
    ['scanning an identity', () => {
      vi.spyOn(Claim169ScannerService, 'scan').mockResolvedValue({
        identity: { id: 'ID-1', fullName: 'Alice' }, cwt: {}, isVerified: true, isExpired: false,
      } as never)
      click('.claim169-scanner__btn')
    }],
  ])('counts %s as a change', async (_what, change) => {
    const app = await openForm(EDIT, 'Hello Alice')
    change()
    await settle()

    await app.router.push('/tools')
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(app.path()).toBe(EDIT)
  })

  it.each([
    ['an edit left at once', () => type('name', 'Alicia')],
    ['clearing a choice with the Delete key', () => press(document.querySelector('select[name="data[status]"]')!, 'Delete')],
    ['removing one of several values', () => click('.formio-component-phones [ref="removeRow"]')],
  ])('counts %s as a change, before and after Form.io reports it', async (_what, change) => {
    const app = await openForm(EDIT, 'Hello Alice')
    change()

    app.button('Cancel').click()
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    await settle()
    await app.router.push('/tools')
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(app.path()).toBe(EDIT)
  })

  it.each([
    ['another record', EDIT, 'Hello Alice', `${LIST}/h2/edit`],
    ['another form', NEW, 'Hello nobody', `/app/${PROGRAM_A}/person/new`],
  ])('asks before moving to %s on the same route', async (_what, path, greeting, other) => {
    await addRecord(PROGRAM_A, 'h2', { name: 'Bo' })
    const app = await openForm(path, greeting)
    type('name', 'Alicia')

    await app.router.push(other)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(app.path()).toBe(path)

    confirm.mockReturnValue(true)
    await app.router.push(other)
    expect(app.path()).toBe(other)
  })

  it('lets the user leave after using a form without changing an answer', async () => {
    const app = await openForm(EDIT, 'Hello Alice')
    click('input[name="data[name]"]')
    press(field('name')!, 'Tab')
    document.title = 'Recalculated'
    openForms().at(-1)!.triggerChange({})
    await vi.waitFor(() => expect(field('openedOn')?.value).toBe('Recalculated'))
    await settle()

    await app.router.push('/tools')
    expect(confirm).not.toHaveBeenCalled()
    expect(app.path()).toBe('/tools')
  })

  it('lets the user leave after tapping a record that was still loading', async () => {
    const app = await mountApp(EDIT)
    await vi.waitFor(() => {
      field('name')?.click()
      expect(field('greeting')?.value).toBe('Hello Alice')
    }, { timeout: 5000, interval: 1 })
    await settle()

    await app.router.push('/tools')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('counts verifying an answer as a change and keeps the matching choice selected', async () => {
    const app = await openForm(EDIT, 'Hello Alice')
    expect(checkedGender()).toBe('Male')

    click('.formio-component-gender .inji-verifiable__btn')
    useInjiVerification().completeScan({
      format: 'jwt-vc', issuerDid: 'did:web:issuer.example', types: [], claims: { gender: 'Male' },
      isVerified: true, rawDigest: 'digest', raw: 'raw',
    })
    await settle()

    expect(checkedGender()).toBe('Male')
    await app.router.push('/tools')
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('saves an edit once, without a prompt, and counts it as pending', async () => {
    const app = await openForm(EDIT, 'Hello Alice')
    expect(app.chip()).toBe('Sync status: 1 pending')
    let finishSaving!: () => void
    const { submitForm } = storeModule.store
    const save = submitForm.getMockImplementation()!
    submitForm.mockImplementationOnce(async (event) => {
      await new Promise<void>((resolve) => (finishSaving = resolve))
      await save(event)
    })
    type('name', 'Alicia')
    await settle()

    submitForm.mockClear()
    app.button('Submit').click()
    await vi.waitFor(() => expect(submitForm).toHaveBeenCalledTimes(1))
    openForms().at(-1)!.emit('submit', { data: { name: 'Alicia' } })
    finishSaving()

    await vi.waitFor(() => expect(app.path()).toBe(DETAIL))
    expect(submitForm).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(app.chip()).toBe('Sync status: 2 pending'))
    await vi.waitFor(() => expect(app.title()).toBe('Alicia'))
  })

  it('saves a new record without a prompt and counts it as pending', async () => {
    const app = await openForm(NEW, 'Hello nobody')
    type('name', 'Noor')
    await settle()

    app.button('Submit').click()

    await vi.waitFor(() => expect(app.path()).toBe(LIST))
    expect(confirm).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(app.chip()).toBe('Sync status: 2 pending'))
  })

  describe('Cancel', () => {
    it.each([
      ['a new form', NEW, 'Hello nobody'],
      ['a saved record', EDIT, 'Hello Alice'],
    ])('returns to the page %s was opened from', async (_what, path, greeting) => {
      const app = await mountApp('/tools')
      await app.router.push(path)
      await vi.waitFor(() => expect(field('greeting')?.value).toBe(greeting), 5000)
      await settle()
      openedFrom('/tools')

      app.button('Cancel').click()
      await vi.waitFor(() => expect(app.path()).toBe('/tools'))
    })

    it.each([
      ['the list from a new form', LIST, NEW, 'Hello nobody'],
      ['the record from its form', DETAIL, EDIT, 'Hello Alice'],
    ])('goes to %s opened directly, whatever the tab showed before', async (_what, fallback, path, greeting) => {
      const app = await openForm(path, greeting)
      openedFrom(null)
      vi.spyOn(window.history, 'length', 'get').mockReturnValue(5)

      app.button('Cancel').click()
      await vi.waitFor(() => expect(app.path()).toBe(fallback))
    })
  })
})
