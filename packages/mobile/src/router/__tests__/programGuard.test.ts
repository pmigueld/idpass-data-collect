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

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// The real router, guard, auth manager and store module run here. Only the core
// library, storage lookups and views are faked. `holds` delays the store of one
// program, which is what a long local history does on a device.
const { signedIn, holds } = vi.hoisted(() => ({
  signedIn: new Set<string>(),
  holds: new Map<string, Promise<void>>(),
}))

vi.mock('@idpass/data-collect-core', () => {
  const adapter = () =>
    vi.fn().mockImplementation(function (appId: string) {
      return { appId, initialize: vi.fn().mockResolvedValue(undefined) }
    })
  const storage = () =>
    vi.fn().mockImplementation(function ({ appId }: { appId: string }) {
      return { appId, initialize: () => holds.get(appId) ?? Promise.resolve() }
    })
  return {
    SyncLevel: { LOCAL: 0, REMOTE: 1 },
    IndexedDbEventStorageAdapter: adapter(),
    IndexedDbEntityStorageAdapter: adapter(),
    IndexedDbAuthStorageAdapter: adapter(),
    AuthManager: vi.fn().mockImplementation(function () {
      return { initialize: vi.fn().mockResolvedValue(undefined) }
    }),
    DeviceIdentity: vi.fn().mockImplementation(function () {
      return { getOrCreateDeviceId: vi.fn().mockResolvedValue('device-test') }
    }),
    EventApplierService: vi.fn(),
    InternalSyncManager: vi.fn(),
    EntityStoreImpl: storage(),
    EventStoreImpl: storage(),
    EntityDataManager: vi.fn().mockImplementation(function (_events: unknown, { appId }: { appId: string }) {
      return { appId, isAuthenticated: async () => signedIn.has(appId) }
    }),
  }
})

vi.mock('@/store/tenant', () => ({
  useTenantStore: () => ({ getTenant: async (id: string) => ({ _data: { id, authConfigs: [] } }) }),
}))
vi.mock('@/utils/getSyncServerByAppId', () => ({
  getSyncServerUrlByAppId: async (id: string) => `https://${id}.test`,
}))
vi.mock('@/authentication/MobileAuthStorage', () => ({
  MobileAuthStorage: vi.fn().mockImplementation(function () {
    return { getLastProvider: async () => null }
  }),
}))
vi.mock('@/services/SecureStorageService', () => ({
  SecureStorageService: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
}))
vi.mock('@/services/AppLockService', () => ({ AppLockService: { lock: vi.fn() } }))
vi.mock('@/views/HomeView.vue', () => ({ default: { render: () => null } }))
vi.mock('@/views/AppView.vue', () => ({ default: { render: () => null } }))
vi.mock('@/views/auth/AuthScreen.vue', () => ({ default: { render: () => null } }))

const hold = (appId: string) => {
  let release = () => {}
  holds.set(appId, new Promise((resolve) => (release = resolve)))
  return () => {
    holds.delete(appId)
    release()
  }
}

/** Lets pending navigations run as far as they can without a held store. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

const setup = async () => {
  setActivePinia(createPinia())
  const { default: router } = await import('@/router')
  const stores = await import('@/store')
  const active = () => (stores.store as unknown as { appId: string } | undefined)?.appId
  const confirmed: { path: string; store: string | undefined }[] = []
  router.afterEach((to, _from, failure) => {
    if (!failure) confirmed.push({ path: to.path, store: active() })
  })
  return { router, active, confirmed }
}

describe('opening programs in quick succession', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    window.history.replaceState(null, '', '/')
    holds.clear()
    signedIn.clear()
    for (const id of ['a', 'b', 'c']) signedIn.add(id)
  })

  it('confirms a program tapped twice while another one is still opening with its own store', async () => {
    const { router, active, confirmed } = await setup()
    await router.push('/app/a')
    await router.push('/')
    const releaseB = hold('b')
    const releaseC = hold('c')

    const navigations = [router.push('/app/b')]
    await flush()
    navigations.push(router.push('/app/c'))
    await flush()
    navigations.push(router.push('/app/c'))
    await flush()
    releaseB()
    await flush()
    releaseC()
    await Promise.all(navigations)

    expect(router.currentRoute.value.path).toBe('/app/c')
    expect(active()).toBe('c')
    expect(confirmed.filter(({ path }) => path !== '/')).toEqual([
      { path: '/app/a', store: 'a' },
      { path: '/app/c', store: 'c' },
    ])
  })

  it('keeps a program with no session closed while another one is opening', async () => {
    const { router, confirmed } = await setup()
    signedIn.delete('c')
    const releaseB = hold('b')
    const releaseC = hold('c')

    const navigations = [router.push('/app/b')]
    await flush()
    navigations.push(router.push('/app/c'), router.push('/app/c'))
    await flush()
    releaseB()
    await flush()
    releaseC()
    await Promise.all(navigations)

    expect(router.currentRoute.value.path).toBe('/app/c/login')
    expect(confirmed.map(({ path }) => path)).not.toContain('/app/c')
  })

  it('returns to the first program when the second is still opening', async () => {
    const { router, active } = await setup()
    await router.push('/app/a')
    const releaseB = hold('b')

    const navigations = [router.push('/app/b')]
    await flush()
    navigations.push(router.push('/app/a?again=1'))
    await flush()
    releaseB()
    await Promise.all(navigations)

    expect(router.currentRoute.value.path).toBe('/app/a')
    expect(active()).toBe('a')
  })

  it('goes back to Home without waiting for a program that is still opening', async () => {
    const { router } = await setup()
    await router.push('/app/a')
    const releaseB = hold('b')

    const opening = router.push('/app/b')
    await flush()
    await router.push('/')

    expect(router.currentRoute.value.path).toBe('/')
    releaseB()
    await opening
    expect(router.currentRoute.value.path).toBe('/')
  })

  it('initializes the requested program when the auth manager is busy with another', async () => {
    await setup()
    const { useAuthManagerStore } = await import('@/store/authManager')
    const authManager = useAuthManagerStore()
    const releaseB = hold('b')

    const first = authManager.initialize('b')
    const second = authManager.initialize('c')
    expect(authManager.isInitialized).toBe(false)
    releaseB()
    await Promise.all([first, second])

    expect(authManager.appId).toBe('c')
    expect((authManager.authManager as unknown as { appId: string }).appId).toBe('c')
  })
})
