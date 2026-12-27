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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import UsersView from '../UsersView.vue'
import { envKeyFor } from '@/composables/useFeatureFlag'

// Mock the API module so the component is fully isolated.
const mockGetUsers = vi.fn()
const mockUpdateUser = vi.fn()
const mockGetApps = vi.fn()
const mockCreateUser = vi.fn()
const mockDeleteUser = vi.fn()

vi.mock('@/api', () => ({
  getUsers: (...args: unknown[]) => mockGetUsers(...args),
  updateUser: (...args: unknown[]) => mockUpdateUser(...args),
  getApps: (...args: unknown[]) => mockGetApps(...args),
  createUser: (...args: unknown[]) => mockCreateUser(...args),
  deleteUser: (...args: unknown[]) => mockDeleteUser(...args),
}))

const showSnackbar = vi.fn()

vi.mock('@/stores/snackBar', () => ({
  useSnackBarStore: vi.fn(() => ({ showSnackbar })),
}))

const vuetify = createVuetify({ components, directives })

let activeWrapper: VueWrapper | null = null

const FLAG_KEY = envKeyFor('scopedSync')

async function mountUsersView() {
  const wrapper = mount(UsersView, {
    attachTo: document.body,
    global: {
      plugins: [vuetify],
    },
  })
  activeWrapper = wrapper
  // Allow `onMounted` -> getUsers/getApps to settle.
  await flushPromises()
  await flushPromises()
  return wrapper
}

/**
 * Open the edit dialog for the first user. Tests below assume one user has
 * already been seeded into `mockGetUsers`.
 */
async function openEditDialog() {
  // The action button uses an mdi-pencil icon. Vuetify renders these as
  // <button> elements inside the data table; querying by `.v-icon--size-default`
  // is fragile, so click via the mdi class on the icon.
  const pencil = document.querySelector('.mdi-pencil') as HTMLElement | null
  expect(pencil).toBeTruthy()
  pencil!.closest('button')!.click()
  await flushPromises()
}

describe('UsersView', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    document.body.innerHTML = ''
    mockGetApps.mockResolvedValue({ data: [{ id: 'p1', name: 'Program One' }] })
    mockUpdateUser.mockResolvedValue({})
    // Default: feature flag on (default behaviour from useFeatureFlag).
    vi.stubEnv(FLAG_KEY, 'true')
  })

  afterEach(() => {
    activeWrapper?.unmount()
    activeWrapper = null
    document.body.innerHTML = ''
    vi.unstubAllEnvs()
  })

  it('renders the per-assignment override section when scopedSync flag is on', async () => {
    mockGetUsers.mockResolvedValue([
      {
        id: 'u1',
        email: 'alice@example.com',
        role: 'USER',
        programIds: ['p1'],
        roleAssignments: [{ programId: 'p1', role: 'USER' }],
      },
    ])
    await mountUsersView()
    await openEditDialog()

    const section = document.querySelector('[data-testid="role-assignments-section"]')
    expect(section).toBeTruthy()

    const row = document.querySelector('[data-testid="role-assignment-row-p1"]')
    expect(row).toBeTruthy()
  })

  it('hides the override controls when scopedSync flag is off while keeping per-program role selection', async () => {
    vi.stubEnv(FLAG_KEY, 'false')
    mockGetUsers.mockResolvedValue([
      {
        id: 'u1',
        email: 'alice@example.com',
        role: 'USER',
        programIds: ['p1'],
        roleAssignments: [{ programId: 'p1', role: 'USER' }],
      },
    ])
    await mountUsersView()
    await openEditDialog()

    const section = document.querySelector('[data-testid="role-assignments-section"]')
    expect(section).toBeTruthy()

    const roleSelect = document.querySelector('[data-testid="role-assignment-role-p1"]')
    expect(roleSelect).toBeTruthy()

    const overrideToggle = document.querySelector(
      '[data-testid="role-assignment-override-toggle-p1"]',
    )
    expect(overrideToggle).toBeFalsy()
  })

  it('persists syncScopeOverride on save when an override is set', async () => {
    mockGetUsers.mockResolvedValue([
      {
        id: 'u1',
        email: 'alice@example.com',
        role: 'USER',
        programIds: ['p1'],
        roleAssignments: [
          {
            programId: 'p1',
            role: 'USER',
            syncScopeOverride: { areaIds: ['A1'], entityTypes: null, timeWindow: null },
          },
        ],
      },
    ])
    await mountUsersView()
    await openEditDialog()

    // Override exists -> the "Override active" chip should render.
    const activeChip = document.querySelector(
      '[data-testid="role-assignment-override-active-p1"]',
    )
    expect(activeChip).toBeTruthy()

    // Click the dialog's Save button. Vuetify dialogs portal into body, so
    // a body-level query is required.
    const allButtons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[]
    const saveBtn = allButtons.find((b) => b.textContent?.trim() === 'Save')
    expect(saveBtn).toBeTruthy()
    saveBtn!.click()
    await flushPromises()

    expect(mockUpdateUser).toHaveBeenCalledTimes(1)
    const payload = mockUpdateUser.mock.calls[0][0]
    expect(payload.id).toBe('u1')
    expect(payload.roleAssignments).toEqual([
      {
        programId: 'p1',
        role: 'enumerator',
        syncScopeOverride: { areaIds: ['A1'], entityTypes: null, timeWindow: null },
      },
    ])
  })

  it('blocks save and shows a snackbar when an override editor is in an invalid state', async () => {
    mockGetUsers.mockResolvedValue([
      {
        id: 'u1',
        email: 'alice@example.com',
        role: 'USER',
        programIds: ['p1'],
        // Start with no override; user will toggle "areas" on without input,
        // putting the SyncScopeForm into an invalid state.
        roleAssignments: [{ programId: 'p1', role: 'USER' }],
      },
    ])
    await mountUsersView()
    await openEditDialog()

    // Expand the override panel for p1.
    const toggle = document.querySelector(
      '[data-testid="role-assignment-override-toggle-p1"]',
    ) as HTMLButtonElement | null
    expect(toggle).toBeTruthy()
    toggle!.click()
    await flushPromises()

    // Toggle "Restrict by area IDs" on — empty list -> invalid form state.
    const areasToggle = document.querySelector(
      '[data-testid="role-assignment-override-p1-areas-toggle"] input[type="checkbox"]',
    ) as HTMLInputElement | null
    expect(areasToggle).toBeTruthy()
    areasToggle!.click()
    await flushPromises()

    // Click Save.
    const allButtons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[]
    const saveBtn = allButtons.find((b) => b.textContent?.trim() === 'Save')
    expect(saveBtn).toBeTruthy()
    saveBtn!.click()
    await flushPromises()

    // Save must NOT call the API; the user gets a snackbar telling them to
    // fix the override before saving.
    expect(mockUpdateUser).not.toHaveBeenCalled()
    expect(showSnackbar).toHaveBeenCalled()
    const calls = showSnackbar.mock.calls
    const someErrorAboutOverrides = calls.some(
      ([msg, level]) =>
        typeof msg === 'string' &&
        msg.toLowerCase().includes('sync-scope override') &&
        level === 'error',
    )
    expect(someErrorAboutOverrides).toBe(true)
  })

  it('omits syncScopeOverride when the user clears it', async () => {
    mockGetUsers.mockResolvedValue([
      {
        id: 'u1',
        email: 'alice@example.com',
        role: 'USER',
        programIds: ['p1'],
        roleAssignments: [
          {
            programId: 'p1',
            role: 'USER',
            syncScopeOverride: { areaIds: ['A1'], entityTypes: null, timeWindow: null },
          },
        ],
      },
    ])
    await mountUsersView()
    await openEditDialog()

    // Expand the override panel
    const toggle = document.querySelector(
      '[data-testid="role-assignment-override-toggle-p1"]',
    ) as HTMLButtonElement | null
    expect(toggle).toBeTruthy()
    toggle!.click()
    await flushPromises()

    // Click "Clear override"
    const clearBtn = document.querySelector(
      '[data-testid="role-assignment-override-clear-p1"]',
    ) as HTMLButtonElement | null
    expect(clearBtn).toBeTruthy()
    clearBtn!.click()
    await flushPromises()

    // Save
    const allButtons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[]
    const saveBtn = allButtons.find((b) => b.textContent?.trim() === 'Save')
    saveBtn!.click()
    await flushPromises()

    expect(mockUpdateUser).toHaveBeenCalledTimes(1)
    const payload = mockUpdateUser.mock.calls[0][0]
    expect(payload.roleAssignments).toEqual([{ programId: 'p1', role: 'enumerator' }])
    expect(payload.roleAssignments[0]).not.toHaveProperty('syncScopeOverride')
  })

  it('resets edit state when dialog is dismissed via scrim/ESC before opening Create User', async () => {
    mockGetUsers.mockResolvedValue([
      {
        id: 'u1',
        email: 'alice@example.com',
        role: 'ADMIN',
        programIds: ['p1'],
        roleAssignments: [{ programId: 'p1', role: 'ADMIN' }],
      },
    ])
    const wrapper = await mountUsersView()
    await openEditDialog()

    // Confirm Edit dialog opened with Alice's data.
    expect(document.body.textContent).toContain('Edit User')
    const emailInputEdit = document.querySelector('input[type="email"]') as HTMLInputElement
    expect(emailInputEdit.value).toBe('alice@example.com')

    // Simulate ESC / backdrop scrim dismissal via v-dialog update:modelValue(false).
    const dialog = wrapper.findComponent(components.VDialog)
    dialog.vm.$emit('update:modelValue', false)
    await flushPromises()

    // Click "Create User" button.
    const allButtons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[]
    const createBtn = allButtons.find((b) => b.textContent?.includes('Create User'))
    expect(createBtn).toBeTruthy()
    createBtn!.click()
    await flushPromises()

    expect(document.body.textContent).toContain('Create User')
    const emailInputCreate = document.querySelector('input[type="email"]') as HTMLInputElement
    expect(emailInputCreate.value).toBe('')
    expect(document.querySelector('[data-testid="role-assignments-section"]')).toBeFalsy()
  })

  it('rejects blank and malformed email addresses client-side', async () => {
    mockGetUsers.mockResolvedValue([])
    await mountUsersView()

    const allButtons = Array.from(document.querySelectorAll('button')) as HTMLButtonElement[]
    const createBtn = allButtons.find((b) => b.textContent?.includes('Create User'))
    createBtn!.click()
    await flushPromises()

    const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement
    passwordInput.value = 'ValidPass1!'
    passwordInput.dispatchEvent(new Event('input'))
    await flushPromises()

    // Try saving with blank email
    const saveBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    saveBtn.click()
    await flushPromises()
    expect(mockCreateUser).not.toHaveBeenCalled()

    // Try saving with malformed email
    const emailInput = document.querySelector('input[type="email"]') as HTMLInputElement
    emailInput.value = 'not-an-email'
    emailInput.dispatchEvent(new Event('input'))
    await flushPromises()

    saveBtn.click()
    await flushPromises()
    expect(mockCreateUser).not.toHaveBeenCalled()
  })

  it('calls fetchUsers after creating a user so the new row has its DB id', async () => {
    mockGetUsers
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: '42',
          email: 'newuser@example.com',
          role: 'USER',
          programIds: [],
          roleAssignments: [],
        },
      ])
    mockCreateUser.mockResolvedValue({ message: 'User created successfully' })

    await mountUsersView()

    const createBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create User'),
    ) as HTMLButtonElement
    createBtn.click()
    await flushPromises()

    const emailInput = document.querySelector('input[type="email"]') as HTMLInputElement
    emailInput.value = 'newuser@example.com'
    emailInput.dispatchEvent(new Event('input'))

    const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement
    passwordInput.value = 'ValidPass1!'
    passwordInput.dispatchEvent(new Event('input'))
    await flushPromises()

    const saveBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    expect(mockCreateUser).toHaveBeenCalledTimes(1)
    expect(mockGetUsers).toHaveBeenCalledTimes(2)
  })

  it('normalizes legacy ADMIN role assignments to system-admin on load and save', async () => {
    mockGetUsers.mockResolvedValue([
      {
        id: 'u2',
        email: 'admin@example.com',
        role: 'ADMIN',
        programIds: ['p1'],
        roleAssignments: [{ programId: 'p1', role: 'ADMIN' }],
      },
    ])
    await mountUsersView()
    await openEditDialog()

    const saveBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    expect(mockUpdateUser).toHaveBeenCalledTimes(1)
    expect(mockUpdateUser.mock.calls[0][0].roleAssignments).toEqual([
      { programId: 'p1', role: 'system-admin' },
    ])
  })

  it('clears stale validation errors when dialog is dismissed and reopened', async () => {
    mockGetUsers.mockResolvedValue([])
    const wrapper = await mountUsersView()

    const createBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create User'),
    ) as HTMLButtonElement
    createBtn.click()
    await flushPromises()

    // Trigger validation failure by saving with empty fields
    const saveBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    saveBtn.click()
    await flushPromises()
    expect(document.body.textContent).toContain('Email is required')

    // Dismiss via scrim/ESC
    const dialog = wrapper.findComponent(components.VDialog)
    dialog.vm.$emit('update:modelValue', false)
    await flushPromises()

    // Reopen Create User dialog — validation errors must be cleared
    createBtn.click()
    await flushPromises()
    expect(document.body.textContent).not.toContain('Email is required')
  })

  it('trims whitespace-padded email addresses in submitted API payload', async () => {
    mockGetUsers.mockResolvedValue([])
    mockCreateUser.mockResolvedValue({ message: 'User created successfully' })

    await mountUsersView()

    const createBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create User'),
    ) as HTMLButtonElement
    createBtn.click()
    await flushPromises()

    const emailInput = document.querySelector('input[type="email"]') as HTMLInputElement
    emailInput.value = '  padded@example.com  '
    emailInput.dispatchEvent(new Event('input'))

    const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement
    passwordInput.value = 'ValidPass1!'
    passwordInput.dispatchEvent(new Event('input'))
    await flushPromises()

    const saveBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    expect(mockCreateUser).toHaveBeenCalledTimes(1)
    expect(mockCreateUser.mock.calls[0][0].email).toBe('padded@example.com')
  })

  it('shows warning snackbar instead of overwriting when fetchUsers fails after createUser', async () => {
    mockGetUsers
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('Network error'))
    mockCreateUser.mockResolvedValue({ message: 'User created successfully' })

    await mountUsersView()

    const createBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Create User'),
    ) as HTMLButtonElement
    createBtn.click()
    await flushPromises()

    const emailInput = document.querySelector('input[type="email"]') as HTMLInputElement
    emailInput.value = 'created@example.com'
    emailInput.dispatchEvent(new Event('input'))

    const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement
    passwordInput.value = 'ValidPass1!'
    passwordInput.dispatchEvent(new Event('input'))
    await flushPromises()

    const saveBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement
    saveBtn.click()
    await flushPromises()

    expect(mockCreateUser).toHaveBeenCalledTimes(1)
    const lastCall = showSnackbar.mock.calls[showSnackbar.mock.calls.length - 1]
    expect(lastCall).toEqual(['User created, but failed to refresh the user list', 'warning'])
  })
})
