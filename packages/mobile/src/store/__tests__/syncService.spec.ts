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

import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const entityStore = vi.hoisted(() => ({
  getAllEntities: vi.fn(),
  getUnsyncedEventsCount: vi.fn(),
  syncWithSyncServer: vi.fn(),
}))

vi.mock('@/store', () => ({ store: entityStore }))

import { useSyncService } from '@/store/syncService'

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const countsAre = (total: number, pending: number) => {
  entityStore.getAllEntities.mockResolvedValue(Array(total).fill({}))
  entityStore.getUnsyncedEventsCount.mockResolvedValue(pending)
}

describe('syncService program status', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    countsAre(0, 0)
    entityStore.syncWithSyncServer.mockResolvedValue(undefined)
  })

  it('claims nothing until the opened program\'s counts are read', async () => {
    countsAre(5, 2)
    const sync = useSyncService()
    expect(sync.countsLoaded).toBe(false)

    await sync.activate('a')

    expect(sync).toMatchObject({ currentAppId: 'a', countsLoaded: true, totalEntities: 5, pendingCount: 2 })
  })

  it('leaves counts unclaimed when they cannot be read', async () => {
    entityStore.getAllEntities.mockRejectedValue(new Error('storage unavailable'))
    const sync = useSyncService()

    await sync.activate('a')

    expect(sync.countsLoaded).toBe(false)
  })

  it('starts clean for another program and drops a count still running for the previous one', async () => {
    const sync = useSyncService()
    const slow = deferred<unknown[]>()
    entityStore.getAllEntities.mockReturnValueOnce(slow.promise)
    entityStore.getUnsyncedEventsCount.mockResolvedValueOnce(9)
    const previous = sync.activate('a')

    countsAre(1, 0)
    await sync.activate('b')
    slow.resolve(Array(9).fill({}))
    await previous

    expect(sync).toMatchObject({ currentAppId: 'b', totalEntities: 1, pendingCount: 0 })
  })

  it('does not let the previous program\'s sync end or fail the next one\'s', async () => {
    const sync = useSyncService()
    const syncA = deferred<void>()
    const syncB = deferred<void>()
    entityStore.syncWithSyncServer.mockReturnValueOnce(syncA.promise).mockReturnValueOnce(syncB.promise)

    await sync.activate('a')
    const a = sync.startSync('a')
    await sync.activate('b')
    const b = sync.startSync('b')
    syncA.reject(new Error('Session expired'))

    expect(await a).toMatchObject({ success: false, error: 'Session expired', outdated: true })
    expect(sync).toMatchObject({ isSyncing: true, lastSyncError: null, syncHistory: [] })

    syncB.resolve()
    expect(await b).toEqual({ success: true })
    expect(sync).toMatchObject({ isSyncing: false, currentAppId: 'b' })
    expect(sync.syncHistory).toHaveLength(1)
  })

  it('takes the counts from the latest read, whichever finishes last', async () => {
    const sync = useSyncService()
    const slow = deferred<unknown[]>()
    entityStore.getAllEntities.mockReturnValueOnce(slow.promise)
    const opening = sync.activate('a')

    countsAre(1, 1)
    await sync.refreshCounts()
    slow.resolve([])
    await opening

    expect(sync).toMatchObject({ countsLoaded: true, totalEntities: 1, pendingCount: 1, isSynced: false })
  })

  it('does not know the counts after a write until they are read again', async () => {
    const sync = useSyncService()
    await sync.activate('a')
    expect(sync.isSynced).toBe(true)

    const fresh = deferred<unknown[]>()
    entityStore.getAllEntities.mockReturnValueOnce(fresh.promise)
    entityStore.getUnsyncedEventsCount.mockResolvedValueOnce(1)
    const reading = sync.refreshCounts()
    expect(sync).toMatchObject({ countsLoaded: false, isSynced: false })

    fresh.resolve([{}])
    await reading
    expect(sync).toMatchObject({ countsLoaded: true, pendingCount: 1 })
  })

  it('does not fall back to an older read when the latest one fails', async () => {
    const sync = useSyncService()
    const slow = deferred<unknown[]>()
    entityStore.getAllEntities.mockReturnValueOnce(slow.promise)
    const opening = sync.activate('a')

    entityStore.getAllEntities.mockRejectedValueOnce(new Error('storage unavailable'))
    await sync.refreshCounts()
    slow.resolve([])
    await opening
    expect(sync.countsLoaded).toBe(false)

    countsAre(1, 1)
    await sync.refreshCounts()
    expect(sync).toMatchObject({ countsLoaded: true, pendingCount: 1 })
  })

  it.each([
    ['succeeds', (push: ReturnType<typeof deferred<void>>) => push.resolve()],
    ['fails', (push: ReturnType<typeof deferred<void>>) => push.reject(new Error('HTTP 500'))],
  ])('reads the counts again when an earlier sync of the reopened program %s', async (_how, finish) => {
    const sync = useSyncService()
    const push = deferred<void>()
    entityStore.syncWithSyncServer.mockReturnValueOnce(push.promise)
    countsAre(1, 1)
    await sync.activate('a')
    const earlier = sync.startSync('a')
    await sync.activate('b')
    await sync.activate('a')
    expect(sync.pendingCount).toBe(1)

    countsAre(1, 0)
    finish(push)
    await earlier

    await vi.waitFor(() => expect(sync).toMatchObject({ countsLoaded: true, pendingCount: 0 }))
    expect(sync).toMatchObject({ isSyncing: false, lastSyncTime: null, lastSyncError: null, syncHistory: [] })
  })

  it('keeps the last sync result when the same program is opened again', async () => {
    const sync = useSyncService()
    await sync.activate('a')
    entityStore.syncWithSyncServer.mockRejectedValueOnce(new Error('HTTP 500'))
    await sync.startSync('a')

    countsAre(3, 1)
    await sync.activate('a')

    expect(sync).toMatchObject({ lastSyncError: 'HTTP 500', totalEntities: 3, pendingCount: 1 })
  })
})
