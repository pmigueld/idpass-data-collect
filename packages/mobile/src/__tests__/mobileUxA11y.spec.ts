/**
 * @vitest-environment jsdom
 */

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
import fs from 'node:fs'
import path from 'node:path'
import { createApp, h, nextTick, ref, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

const MOBILE_ROOT = path.resolve(__dirname, '../..')

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const mockIsOffline = ref(false)
vi.mock('@/composables/useNetworkStatus', () => ({
  useNetworkStatus: () => ({
    isOffline: mockIsOffline,
    updateNetworkStatus: vi.fn(async () => {}),
  }),
}))

vi.mock('@/services/AppLockService', () => ({
  AppLockService: {
    init: vi.fn(async () => {}),
    locked: ref(false),
    resetInactivityTimer: vi.fn(),
  },
}))

vi.mock('@/components/Claim169ScannerOverlay.vue', () => ({
  default: { name: 'Claim169ScannerOverlay', render: () => null },
}))

vi.mock('@/components/InjiVerifyOverlay.vue', () => ({
  default: { name: 'InjiVerifyOverlay', render: () => null },
}))

vi.mock('@/components/LockScreen.vue', () => ({
  default: { name: 'LockScreen', render: () => null },
}))

vi.mock('@/components/AppSnackbar.vue', () => ({
  default: { name: 'AppSnackbar', render: () => null },
}))

vi.mock('@/store', () => ({
  store: {
    getAllEntities: vi.fn(async () => []),
    getUnsyncedEventsCount: vi.fn(async () => 0),
    syncWithSyncServer: vi.fn(async () => {}),
    submitForm: vi.fn(async () => {}),
    searchEntities: vi.fn(async () => []),
    getAllEvents: vi.fn(async () => []),
  },
  initStore: vi.fn(async () => {}),
  closeStore: vi.fn(async () => {}),
}))

const mockTenantApp = {
  id: 'app-1',
  name: 'Field Survey',
  version: '1.0.0',
  entityForms: [
    {
      name: 'household',
      title: 'Household',
      description: 'Household registration',
      entityType: 'group',
      formio: { components: [] },
    },
  ],
}

vi.mock('@/database', () => ({
  useDatabase: () => ({
    tenantapps: {
      find: () => ({
        exec: vi.fn(async () => [mockTenantApp]),
        $: { subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })) },
      }),
    },
  }),
}))

vi.mock('@/components/FormioWrapper.vue', () => ({
  default: {
    name: 'FormioWrapper',
    emits: ['change', 'submit', 'error'],
    setup(_props: unknown, { emit }: { emit: (event: string, payload?: unknown) => void }) {
      return () =>
        h('div', { 'data-testid': 'formio-mock' }, [
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'trigger-change',
              onClick: () => emit('change', { changed: { component: { key: 'name' } }, data: { name: 'Alice' } }),
            },
            'Change'
          ),
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'trigger-submit',
              onClick: () => emit('submit', { data: { name: 'Alice' } }),
            },
            'Submit'
          ),
        ])
    },
  },
}))

import AppComponent from '@/App.vue'
import ToolsView from '@/views/ToolsView.vue'
import NewView from '@/views/NewView.vue'
import { useSyncService } from '@/store/syncService'
import { useSyncStatus } from '@/composables/useSyncStatus'
import { DEFAULT_APP_TITLE, usePageTitle } from '@/composables/usePageTitle'

const vuetify = createVuetify({ components, directives })

let activeApp: VueApp | null = null
let activeContainer: HTMLElement | null = null

const cleanupMount = () => {
  activeApp?.unmount()
  activeApp = null
  if (activeContainer?.parentNode) {
    activeContainer.parentNode.removeChild(activeContainer)
  }
  activeContainer = null
  document.body.innerHTML = ''
}

const createTestRouter = (): Router =>
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'home', component: { render: () => h('div', 'Home') }, meta: { title: DEFAULT_APP_TITLE } },
      { path: '/tools', name: 'tools', component: ToolsView, meta: { title: 'Tools' } },
      { path: '/tools/claim169', name: 'claim169-hub', component: { render: () => h('div', 'Claim169') }, meta: { title: 'Claim-169 Verification' } },
      { path: '/settings', name: 'settings', component: { render: () => h('div', 'Settings') }, meta: { title: 'Settings' } },
      { path: '/app/:id', name: 'app', component: { render: () => h('div', 'App') }, meta: { title: 'Collection Program' } },
      { path: '/app/:id/:entity', name: 'entity', component: { render: () => h('div', 'Entity') }, meta: { title: 'Entity List' } },
      {
        path: '/app/:id/:entity/new',
        name: 'entity-new',
        component: NewView,
        props: (r) => ({ id: r.params.id, entity: r.params.entity }),
        meta: { title: 'New Entry' },
      },
      {
        path: '/app/:id/:entity/:guid/edit',
        name: 'entity-edit',
        component: { render: () => h('div', 'Edit') },
        meta: { title: 'Edit Entry' },
      },
    ],
  })

describe('Mobile UI/UX Overhaul & Accessibility (Issue #51)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockIsOffline.value = false
    usePageTitle().resetPageTitle()
  })

  afterEach(() => {
    cleanupMount()
    vi.restoreAllMocks()
  })

  describe('index.html accessibility & offline hygiene', () => {
    it('does not disable pinch-zoom (no user-scalable=no) and has no external Google Fonts links', () => {
      const html = fs.readFileSync(path.join(MOBILE_ROOT, 'index.html'), 'utf-8')
      expect(html).not.toMatch(/user-scalable\s*=\s*no/i)
      expect(html).not.toContain('fonts.googleapis.com')
      expect(html).not.toContain('fonts.gstatic.com')
      // Android 10 compatibility check remains intact
      expect(html).toContain('checkWebViewCompatibility')
    })
  })

  describe('useSyncStatus unified status composable', () => {
    it('reflects offline, syncing, error, pending, and synced states', () => {
      const syncService = useSyncService()
      const status = useSyncStatus()

      expect(status.state.value).toBe('synced')
      expect(status.label.value).toBe('Synced')

      syncService.pendingCount = 3
      expect(status.state.value).toBe('pending')
      expect(status.label.value).toBe('3 pending')

      syncService.lastSyncError = 'Network timeout'
      expect(status.state.value).toBe('error')
      expect(status.label.value).toBe('Sync error')

      syncService.isSyncing = true
      expect(status.state.value).toBe('syncing')
      expect(status.label.value).toBe('Syncing...')

      mockIsOffline.value = true
      expect(status.state.value).toBe('offline')
      expect(status.label.value).toBe('Offline · 3 pending')

      syncService.pendingCount = 0
      expect(status.label.value).toBe('Offline')
    })
  })

  describe('App.vue route-driven header, bottom nav hiding, and unified status chip', () => {
    it('updates app bar title from route meta and page title composable, and hides bottom nav on form routes', async () => {
      const router = createTestRouter()
      await router.push('/settings')
      await router.isReady()

      const container = document.createElement('div')
      document.body.appendChild(container)
      const app = createApp({ render: () => h(AppComponent) })
      app.use(createPinia())
      app.use(vuetify)
      app.use(router)
      app.mount(container)
      activeApp = app
      activeContainer = container
      await nextTick()
      await nextTick()

      expect(container.querySelector('.v-app-bar-title')?.textContent?.trim()).toBe('Settings')
      expect(container.querySelector('.v-bottom-navigation')).not.toBeNull()

      // Dynamic page title override
      usePageTitle().setPageTitle('Field Survey')
      await nextTick()
      expect(container.querySelector('.v-app-bar-title')?.textContent?.trim()).toBe('Field Survey')

      // Unified status chip has aria-live="polite"
      const liveRegion = container.querySelector('[aria-live="polite"]')
      expect(liveRegion).not.toBeNull()
      expect(liveRegion?.textContent).toContain('Synced')

      mockIsOffline.value = true
      await nextTick()
      expect(liveRegion?.textContent).toContain('Offline')

      // Navigating to entity-edit hides bottom navigation and resets custom title
      await router.push('/app/app-1/household/guid-1/edit')
      await nextTick()
      await nextTick()
      expect(container.querySelector('.v-bottom-navigation')).toBeNull()
      expect(container.querySelector('.v-app-bar-title')?.textContent?.trim()).toBe('Edit Entry')
    })
  })

  describe('NewView.vue dirty-form route leave guard', () => {
    it('prompts confirmation before leaving when form has unsaved changes', async () => {
      const router = createTestRouter()
      await router.push('/app/app-1/household/new')
      await router.isReady()

      const container = document.createElement('div')
      document.body.appendChild(container)
      const app = createApp({ render: () => h(AppComponent) })
      app.use(createPinia())
      app.use(vuetify)
      app.use(router)
      app.mount(container)
      activeApp = app
      activeContainer = container
      await nextTick()
      await nextTick()
      await nextTick()

      // Bottom nav is hidden on entity-new
      expect(container.querySelector('.v-bottom-navigation')).toBeNull()

      // Mark form dirty via FormioWrapper change event
      const changeBtn = container.querySelector('[data-testid="trigger-change"]') as HTMLButtonElement | null
      expect(changeBtn).not.toBeNull()
      changeBtn!.click()
      await nextTick()

      // Cancel leaving -> stays on entity-new
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
      await router.push('/')
      expect(confirmSpy).toHaveBeenCalledTimes(1)
      expect(router.currentRoute.value.name).toBe('entity-new')

      // Confirm leaving -> navigates to home
      confirmSpy.mockReturnValue(true)
      await router.push('/')
      expect(router.currentRoute.value.name).toBe('home')
    })
  })

  describe('Keyboard & ARIA accessibility on interactive cards and buttons', () => {
    it('ToolsView card has role="button", tabindex="0", aria-label, and responds to Enter key', async () => {
      const router = createTestRouter()
      await router.push('/tools')
      await router.isReady()

      const container = document.createElement('div')
      document.body.appendChild(container)
      const app = createApp({ render: () => h(AppComponent) })
      app.use(createPinia())
      app.use(vuetify)
      app.use(router)
      app.mount(container)
      activeApp = app
      activeContainer = container
      await nextTick()
      await nextTick()

      const card = container.querySelector('.tool-card') as HTMLElement | null
      expect(card).not.toBeNull()
      expect(card?.getAttribute('role')).toBe('button')
      expect(card?.getAttribute('tabindex')).toBe('0')
      expect(card?.getAttribute('aria-label')).toBe('Open Claim-169 Verification')

      card!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await vi.waitFor(() => {
        expect(router.currentRoute.value.name).toBe('claim169-hub')
      })
    })

    it('HomeView, AppView, and DetailView include required ARIA attributes on interactive elements', () => {
      const homeSrc = fs.readFileSync(path.join(MOBILE_ROOT, 'src/views/HomeView.vue'), 'utf-8')
      expect(homeSrc).toContain('role="button"')
      expect(homeSrc).toContain('tabindex="0"')
      expect(homeSrc).toContain('@keydown.enter=')
      expect(homeSrc).toContain('@keydown.space.prevent=')
      expect(homeSrc).toContain('aria-label="Search programs"')

      const appSrc = fs.readFileSync(path.join(MOBILE_ROOT, 'src/views/AppView.vue'), 'utf-8')
      expect(appSrc).toContain('aria-label="Scan Claim-169 QR to find individual"')

      const detailSrc = fs.readFileSync(path.join(MOBILE_ROOT, 'src/views/DetailView.vue'), 'utf-8')
      expect(detailSrc).toContain('View Claim-169 verification details')
      expect(detailSrc).toContain('credential-verified field details')
    })
  })
})
