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

// Each fake is bound to the app id its storage adapter was created with, so a
// test can tell which program a store belongs to.
const { records, gate } = vi.hoisted(() => ({
  records: {} as Record<string, { entities: unknown[]; events: { syncLevel: number }[] }>,
  gate: { promise: Promise.resolve() as Promise<void> },
}))

vi.mock('@idpass/data-collect-core', () => {
  const adapter = () =>
    vi.fn().mockImplementation(function (appId: string) {
      return { appId, initialize: vi.fn().mockResolvedValue(undefined) }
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
    EntityStoreImpl: vi.fn().mockImplementation(function ({ appId }: { appId: string }) {
      return {
        appId,
        initialize: () => gate.promise,
        closeConnection: vi.fn().mockResolvedValue(undefined),
        getAllEntities: async () => records[appId].entities,
      }
    }),
    EventStoreImpl: vi.fn().mockImplementation(function ({ appId }: { appId: string }) {
      return {
        initialize: () => gate.promise,
        closeConnection: vi.fn().mockResolvedValue(undefined),
        getLastLocalSyncTimestamp: async () => '',
        getEventsSince: async () => records[appId].events,
      }
    }),
    EntityDataManager: vi.fn().mockImplementation(function (_events: unknown, entities: { appId: string }) {
      return {
        appId: entities.appId,
        closeConnection: vi.fn().mockResolvedValue(undefined),
        getAllEntities: async () => records[entities.appId].entities,
        getUnsyncedEventsCount: async () =>
          records[entities.appId].events.filter((event) => event.syncLevel === 0).length,
      }
    }),
  }
})

vi.mock('@/services/SecureStorageService', () => ({
  SecureStorageService: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
}))

const activeAppId = (module: { store: unknown }) => (module.store as { appId: string }).appId

describe('program store selection', () => {
  beforeEach(() => {
    vi.resetModules()
    gate.promise = Promise.resolve()
    records.a = { entities: [{}, {}], events: [{ syncLevel: 0 }, { syncLevel: 1 }] }
    records.b = { entities: [{}], events: [] }
  })

  it('initializes a program without changing the active one', async () => {
    const stores = await import('@/store/index')
    await stores.initStore('a')
    expect(stores.selectStore('a')).toBe(true)

    const other = await stores.initStore('b')

    expect((other as unknown as { appId: string }).appId).toBe('b')
    expect(activeAppId(stores)).toBe('a')
  })

  it('selects a program that is already initialized again', async () => {
    const stores = await import('@/store/index')
    await stores.initStore('a')
    await stores.initStore('b')
    stores.selectStore('b')

    expect(stores.selectStore('a')).toBe(true)
    expect(activeAppId(stores)).toBe('a')
  })

  it('reports a program that has no store', async () => {
    const stores = await import('@/store/index')
    await stores.initStore('a')
    stores.selectStore('a')

    expect(stores.hasStore('b')).toBe(false)
    expect(stores.selectStore('b')).toBe(false)
    await stores.closeStore('a')
    expect(stores.hasStore('a')).toBe(false)
  })

  it('counts open and unopened programs and keeps the active one', async () => {
    const stores = await import('@/store/index')
    await stores.initStore('a')
    stores.selectStore('a')

    expect(await stores.readProgramCounts('a')).toEqual({ total: 2, pending: 1 })
    expect(await stores.readProgramCounts('b')).toEqual({ total: 1, pending: 0 })
    expect(stores.hasStore('b')).toBe(false)
    expect(activeAppId(stores)).toBe('a')
  })

  it('keeps the program opened while counts are still loading', async () => {
    const stores = await import('@/store/index')
    await stores.initStore('a')
    let release = () => {}
    gate.promise = new Promise((resolve) => (release = resolve))
    const counts = stores.readProgramCounts('b')

    stores.selectStore('a')
    release()
    await counts

    expect(activeAppId(stores)).toBe('a')
    expect(stores.hasStore('a')).toBe(true)
  })
})
