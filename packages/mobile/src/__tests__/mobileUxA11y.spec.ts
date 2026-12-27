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

import fs from 'node:fs'
import path from 'node:path'
import { effectScope, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/store', async () => (await import('./helpers/fakeData')).storeModule)
vi.mock('@/database', async () => (await import('./helpers/fakeData')).databaseModule)
vi.mock('@idpass/data-collect-core', async () => (await import('./helpers/fakeData')).coreModule)
vi.mock('@/services/AppLockService', () => ({
  AppLockService: { init: vi.fn(async () => {}), locked: ref(false), resetInactivityTimer: vi.fn() },
}))
vi.mock('@/components/Claim169ScannerOverlay.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/InjiVerifyOverlay.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/LockScreen.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/FormioWrapper.vue', () => ({ default: { render: () => null } }))

import appRouter from '@/router'
import { useSyncService } from '@/store/syncService'
import { useSyncStatus } from '@/composables/useSyncStatus'
import { Claim169ScannerService } from '@/services/Claim169ScannerService'
import { PROGRAM_A, PROGRAM_B, addRecord, programs, resetFakeData, storeModule } from './helpers/fakeData'
import { mountApp, press, unmountApps } from './helpers/mountApp'

vi.stubGlobal('__APP_VERSION__', 'test')

const setOffline = (offline: boolean) => window.dispatchEvent(new Event(offline ? 'offline' : 'online'))

const A = `/app/${PROGRAM_A}`
const B = `/app/${PROGRAM_B}`

describe('mobile app shell and accessibility', () => {
  beforeEach(() => {
    resetFakeData()
  })

  afterEach(() => {
    unmountApps()
    setOffline(false)
    vi.restoreAllMocks()
  })

  it('allows pinch-zoom and loads no fonts from the network', () => {
    const html = fs.readFileSync(path.resolve(__dirname, '../../index.html'), 'utf-8')
    expect(html).not.toMatch(/user-scalable\s*=\s*no/i)
    expect(html).not.toMatch(/fonts\.(googleapis|gstatic)\.com/)
    expect(html).toContain('checkWebViewCompatibility')
  })

  describe('page titles', () => {
    it('gives every route a title', () => {
      const untitled = appRouter.getRoutes().filter((route) => !route.meta.title)
      expect(untitled.map((route) => route.name)).toEqual([])
    })

    it('shows each page\'s own title after the previous page has finished leaving', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice' })
      const app = await mountApp(A)
      await vi.waitFor(() => expect(app.title()).toBe('Field Survey'))

      const pageCount = () => document.querySelectorAll('.v-main > *').length
      for (const [to, title] of [
        [`${A}/household`, 'Household'],
        [`${A}/household/h1/detail`, 'Alice'],
        [`${A}/household/h1/edit`, 'Edit Household'],
        [`${A}/household/new`, 'New Household'],
        ['/settings', 'Settings'],
      ]) {
        await app.router.push(to)
        await vi.waitFor(() => expect(app.title()).toBe(title))
        await vi.waitFor(() => expect(pageCount()).toBe(1))
        expect(app.title()).toBe(title)
      }
    }, 15000)

    it('does not let a page that is still loading rename the page opened after it', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice' })
      let finishLoading!: () => void
      storeModule.store.getAllEvents.mockReturnValueOnce(
        new Promise((resolve) => (finishLoading = () => resolve([])))
      )
      const app = await mountApp(`${A}/household/h1/detail`)
      await vi.waitFor(() => expect(storeModule.store.getAllEvents).toHaveBeenCalled())

      await app.router.push('/settings')
      finishLoading()
      await new Promise((resolve) => setTimeout(resolve))

      expect(app.title()).toBe('Settings')
    })

    it('keeps the current name when an earlier visit to the record finishes loading late', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice' })
      let finishLoading!: () => void
      storeModule.store.getAllEvents.mockReturnValueOnce(
        new Promise((resolve) => (finishLoading = () => resolve([])))
      )
      const app = await mountApp(`${A}/household/h1/detail`)
      await vi.waitFor(() => expect(storeModule.store.getAllEvents).toHaveBeenCalled())

      await app.router.push(`${A}/household/h1/edit`)
      await addRecord(PROGRAM_A, 'h1', { name: 'Alicia' })
      await app.router.push(`${A}/household/h1/detail`)
      await vi.waitFor(() => expect(app.title()).toBe('Alicia'))
      finishLoading()
      await new Promise((resolve) => setTimeout(resolve))

      expect(app.title()).toBe('Alicia')
    })
  })

  it('hides the bottom navigation on forms only', async () => {
    const app = await mountApp(A)
    expect(document.querySelector('.v-bottom-navigation')).not.toBeNull()
    await app.router.push(`${A}/household/new`)
    await nextTick()
    expect(document.querySelector('.v-bottom-navigation')).toBeNull()
  })

  describe('sync status', () => {
    it('ranks offline, syncing, error, not loaded, pending, and synced', () => {
      setActivePinia(createPinia())
      const scope = effectScope()
      const { state, label } = scope.run(() => useSyncStatus())!
      const sync = useSyncService()
      const shown = () => [state.value, label.value]

      expect(shown()).toEqual(['idle', 'No program open'])
      sync.countsLoaded = true
      expect(shown()).toEqual(['synced', 'Synced'])
      sync.pendingCount = 3
      expect(shown()).toEqual(['pending', '3 pending'])
      sync.lastSyncError = 'Network timeout'
      expect(shown()).toEqual(['error', 'Sync error'])
      sync.isSyncing = true
      expect(shown()).toEqual(['syncing', 'Syncing...'])
      setOffline(true)
      expect(shown()).toEqual(['offline', 'Offline · 3 pending'])
      sync.countsLoaded = false
      expect(shown()).toEqual(['offline', 'Offline'])
      sync.countsLoaded = true
      sync.pendingCount = 0
      expect(shown()).toEqual(['offline', 'Offline'])
      scope.stop()
    })

    it('makes no claim about records outside a program, and only says when the device is offline', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice' })
      const app = await mountApp(`${A}/household`)
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: 1 pending'))

      for (const page of ['/', '/tools', '/settings', `${A}/login`]) {
        await app.router.push(page)
        await nextTick()
        expect(app.chip(), page).toBeNull()

        setOffline(true)
        await nextTick()
        expect(app.chip(), page).toBe('Sync status: Offline')
        setOffline(false)
        await nextTick()
      }
    })

    it('counts pending records when a page inside the program is opened directly', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice' })
      for (const page of ['household', 'household/h1/detail', 'household/new', 'household/h1/edit']) {
        const app = await mountApp(`${A}/${page}`)
        expect(app.chip(), page).toBeNull()
        await vi.waitFor(() => expect(app.chip(), page).toBe('Sync status: 1 pending'))
        unmountApps()
      }
    })

    it('reports the newly opened program after switching', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice' })
      const app = await mountApp(`${A}/household`)
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: 1 pending'))
      useSyncService().lastSyncError = 'HTTP 500'

      await app.router.push(`${B}/household`)
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: Synced'))
    })

    it('claims nothing after a save whose counts cannot be read', async () => {
      await addRecord(PROGRAM_A, 'p1', { name: 'Pia' }, 'person')
      await storeModule.store.syncWithSyncServer()
      const app = await mountApp(`${A}/person/p1/detail`)
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: Synced'))

      storeModule.store.getUnsyncedEventsCount.mockRejectedValueOnce(new Error('storage unavailable'))
      app.button('Enroll in Program').click()
      await vi.waitFor(() => app.find('.v-dialog .v-list-item').click())
      await vi.waitFor(() => expect(app.chip()).toBeNull())
      setOffline(true)
      await nextTick()
      expect(app.chip()).toBe('Sync status: Offline')
    })

    it('counts an enrolment as soon as it is made', async () => {
      await addRecord(PROGRAM_A, 'p1', { name: 'Pia' }, 'person')
      const app = await mountApp(`${A}/person/p1/detail`)
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: 1 pending'))

      app.button('Enroll in Program').click()
      await vi.waitFor(() => app.find('.v-dialog .v-list-item').click())
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: 2 pending'))
    })

    it('counts an identity check made by quick scan', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice', national_id: 'ID-1' })
      vi.spyOn(Claim169ScannerService, 'scan').mockResolvedValue({
        identity: { id: 'ID-1' }, cwt: { issuer: 'did:web:issuer.example' }, isVerified: true, isExpired: false,
      } as never)
      const app = await mountApp(A)
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: Synced'))
      await vi.waitFor(() => expect(document.querySelector('.entity-row')).not.toBeNull())

      app.button('Scan Claim-169 QR to find individual').click()
      await vi.waitFor(() => expect(app.path()).toBe(`${A}/household/h1/detail`))
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: 1 pending'))
    })

    it('counts an identity saved from the tools into the open program', async () => {
      programs.pop()
      const app = await mountApp(`${A}/household`)
      await vi.waitFor(() => expect(app.chip()).toBe('Sync status: Synced'))
      vi.spyOn(window.history, 'state', 'get').mockReturnValue({
        verifiedIdentity: JSON.stringify({
          identity: { id: 'ID-9', fullName: 'Zed' }, cwt: {}, isVerified: true, isExpired: false,
        }),
      })

      await app.router.push('/claim169-identity')
      await vi.waitFor(() => app.button('Save to Records').click())
      await vi.waitFor(() => expect(useSyncService().pendingCount).toBe(1))
    })

    it('announces changes from one live region that is always present', async () => {
      const app = await mountApp('/tools')
      const region = app.find('.v-app-bar [role="status"]')
      expect(region.textContent?.trim()).toBe('')

      setOffline(true)
      await nextTick()
      expect(region.textContent).toContain('Offline')
      expect(region.querySelector('[role], [aria-live], [aria-label]')).toBeNull()
    })

    it('shows no queue figures in Settings until a program has been opened', async () => {
      await mountApp('/settings')
      const rows = [...document.querySelectorAll('.settings-row')].map((row) => row.textContent?.trim())
      expect(rows).toEqual(expect.arrayContaining(['StatusNo program open', 'Pending events—', 'Total entities—']))
    })
  })

  describe('keyboard and screen-reader access', () => {
    it.each(['Enter', ' '])('opens a program card with the %j key', async (key) => {
      const app = await mountApp('/')
      const card = app.find('[role="button"][aria-label="Open Field Survey"]')
      expect(card.tabIndex).toBe(0)

      press(card, key)
      await vi.waitFor(() => expect(app.path()).toBe(A))
    })

    it('opens a tool card with the Enter key', async () => {
      const app = await mountApp('/tools')
      const card = app.find('[role="button"][aria-label="Open Claim-169 Verification"]')
      expect(card.tabIndex).toBe(0)

      press(card, 'Enter')
      await vi.waitFor(() => expect(app.path()).toBe('/tools/claim169'))
    })

    it.each([
      ['/', 'Search programs'],
      [A, 'Search records'],
      [`${A}/household`, 'Search records'],
    ])('names the search field on %s', async (page, label) => {
      const app = await mountApp(page)
      await vi.waitFor(() => expect(app.find('input[aria-label]').getAttribute('aria-label')).toBe(label))
    })

    it('opens the verification details from the keyboard', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice', claim169_verifiedBy: 'did:web:issuer.example' })
      const app = await mountApp(`${A}/household/h1/detail`)
      const chip = await vi.waitFor(() =>
        app.find('[role="button"][aria-label="View Claim-169 verification details for issuer.example"]')
      )

      press(chip, 'Enter')
      await vi.waitFor(() => expect(document.body.textContent).toContain('Identity provenance'))
    })

    it('says whether the last sync error is expanded', async () => {
      const app = await mountApp('/settings')
      useSyncService().lastSyncError = 'HTTP 500'
      await nextTick()
      const toggle = app.find('.error-header')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')

      toggle.click()
      await nextTick()
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
    })

    // jsdom has no layout; full-size buttons are what the 48px touch target rule applies to.
    it('keeps primary actions at full touch size', async () => {
      await addRecord(PROGRAM_A, 'h1', { name: 'Alice' })
      const app = await mountApp(A)
      for (const [page, labels] of [
        [A, ['Go back', 'Sync', 'Logout']],
        [`${A}/household`, ['New entry']],
        [`${A}/household/h1/detail`, ['Edit', 'View JSON']],
      ] as const) {
        await app.router.push(page)
        for (const label of labels) {
          await vi.waitFor(() => expect(app.button(label).className, label).toContain('v-btn--size-default'))
        }
      }
    })

    it('leaves going back from the scanner to the app bar', async () => {
      const app = await mountApp('/scan-claim169')
      await vi.waitFor(() => app.button('Decode'))
      expect(document.querySelectorAll('.v-main .v-btn--icon')).toHaveLength(0)
      expect(app.button('Go back')).toBeTruthy()
    })
  })
})
