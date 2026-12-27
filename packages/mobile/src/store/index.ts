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

// household-data-manager store
import {
  AuthConfig,
  AuthManager,
  DeviceIdentity,
  EntityDataManager,
  EntityStoreImpl,
  EventStore,
  EventStoreImpl,
  IndexedDbEventStorageAdapter,
  IndexedDbEntityStorageAdapter,
  EventApplierService,
  InternalSyncManager,
  IndexedDbAuthStorageAdapter,
  SyncLevel
} from '@idpass/data-collect-core'
import { SecureStorageService } from '@/services/SecureStorageService'

const REFRESH_TOKEN_KEY_PREFIX = 'sync_refresh_'

/**
 * The store of the program that is currently open. It follows the confirmed
 * route (see `router.afterEach`) and is only reassigned by `selectStore`, so
 * background work cannot change which program the views read and write.
 */
export let store: EntityDataManager

const storeCache = new Map<string, EntityDataManager>()
// Per-app EventStore handles. EntityDataManager keeps `eventStore` private, so
// composables that need to read scope metadata (`getLastScope()`) go through
// this cache. Populated alongside `storeCache` inside `initStore`.
const eventStoreCache = new Map<string, EventStore>()

/**
 * Returns the EventStore associated with an app id, or `null` if `initStore`
 * has not yet been called for that id. Intended for read-only consumers in the
 * UI layer (e.g. the sync-scope badge composable) — do not use to mutate
 * persisted state.
 */
export function getEventStore(appId: string): EventStore | null {
  return eventStoreCache.get(appId) ?? null
}

/**
 * Store refresh token in secure storage for silent re-authentication.
 * Encrypted at rest via iOS Keychain / Android Keystore.
 * Uses a long-lived refresh token (30d) instead of raw credentials.
 */
export async function saveRefreshTokenForReauth(appId: string, refreshToken: string): Promise<void> {
  await SecureStorageService.set(`${REFRESH_TOKEN_KEY_PREFIX}${appId}`, refreshToken)
}

/**
 * Remove stored refresh token (called on explicit logout).
 */
export async function clearRefreshTokenForReauth(appId: string): Promise<void> {
  await SecureStorageService.remove(`${REFRESH_TOKEN_KEY_PREFIX}${appId}`)
}

/** Whether `initStore` has completed for a program that is still cached. */
export const hasStore = (appId: string): boolean => storeCache.has(appId)

/**
 * Makes a program's store the active one.
 *
 * @returns `false` when the program has no initialized store.
 */
export const selectStore = (appId: string): boolean => {
  const selected = storeCache.get(appId)
  if (!selected) return false
  store = selected
  return true
}

/**
 * Creates and caches the store of a program, or returns the cached one. Does
 * not change the active store; use the returned value to work with it.
 */
export const initStore = async (
  appId: string = 'default',
  syncServerUrl: string = import.meta.env.VITE_SYNC_URL,
  authConfigs: AuthConfig[] = []
): Promise<EntityDataManager> => {
  const cached = storeCache.get(appId)
  if (cached) return cached

  const eventStore = new EventStoreImpl(new IndexedDbEventStorageAdapter(appId))
  const entityStore = new EntityStoreImpl(new IndexedDbEntityStorageAdapter(appId))

  const authStorage = new IndexedDbAuthStorageAdapter(appId)
  const authManagerInstance = new AuthManager(authConfigs, syncServerUrl, authStorage)
  // authStorage.initialize() MUST complete before AuthManager.initialize(),
  // because the latter calls authStorage.getUsername() which silently returns
  // "" when the IndexedDB connection is not yet established. That stale empty
  // username then causes handleDefaultLogin's isAuthenticated() check to race
  // and reject the freshly-stored token, bouncing the user back to /login.
  await authStorage.initialize()
  await Promise.all([
    entityStore.initialize(),
    eventStore.initialize(),
    authManagerInstance?.initialize()
  ])

  // Silent re-authentication callback: uses refresh token stored in SecureStorage
  // to obtain a fresh access token when the JWT has expired during sync.
  const reauthenticate = async () => {
    const refreshToken = await SecureStorageService.get(`${REFRESH_TOKEN_KEY_PREFIX}${appId}`)
    if (!refreshToken) {
      throw new Error('No stored refresh token available for re-authentication')
    }
    const normalizedSyncUrl = (syncServerUrl ?? '').trim().replace(/\/+$/, '')
    const response = await fetch(`${normalizedSyncUrl}/api/users/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    })
    if (!response.ok) {
      await clearRefreshTokenForReauth(appId)
      throw new Error('Refresh token expired or invalid — re-login required')
    }
    const data = await response.json() as { token: string; refreshToken: string }
    await authStorage.setToken('default', data.token)
    await saveRefreshTokenForReauth(appId, data.refreshToken)
  }

  const eventApplierService = new EventApplierService(eventStore, entityStore)
  const deviceIdentity = new DeviceIdentity()
  const deviceId = await deviceIdentity.getOrCreateDeviceId()

  // Late-bound EDM reference: InternalSyncManager needs a purgeOutOfScope
  // callback at construction time, but EDM is built after ISM (because EDM's
  // constructor takes ISM). The closure below captures `edmRef` which is
  // populated immediately after the EDM is created. Scope rotation cannot
  // fire before sync runs, so the post-init assignment is always in place
  // by the time the callback is invoked.
  let edmRef: EntityDataManager | null = null
  const purgeOutOfScope = async (keep: readonly string[]) => {
    if (!edmRef) {
      throw new Error(
        'purgeOutOfScope: EntityDataManager not yet initialised — sync rolled back to retry',
      )
    }
    await edmRef.purgeEntitiesNotIn(keep)
  }

  const internalSyncManager = new InternalSyncManager(
    eventStore,
    entityStore,
    eventApplierService,
    syncServerUrl,
    authStorage,
    appId,
    reauthenticate,
    deviceId,
    purgeOutOfScope,
  )

  const entityDataManager = new EntityDataManager(
    eventStore,
    entityStore,
    eventApplierService,
    null,
    internalSyncManager,
    authManagerInstance
  )
  edmRef = entityDataManager
  storeCache.set(appId, entityDataManager)
  eventStoreCache.set(appId, eventStore)
  return entityDataManager
}

/**
 * Reads a program's record counts without changing the active store. A program
 * that is not initialized yet is read through temporary, uncached handles.
 */
export const readProgramCounts = async (
  appId: string
): Promise<{ total: number; pending: number }> => {
  const cached = storeCache.get(appId)
  if (cached) {
    const [entities, pending] = await Promise.all([
      cached.getAllEntities(),
      cached.getUnsyncedEventsCount()
    ])
    return { total: entities.length, pending }
  }

  const entityStore = new EntityStoreImpl(new IndexedDbEntityStorageAdapter(appId))
  const eventStore = new EventStoreImpl(new IndexedDbEventStorageAdapter(appId))
  try {
    await Promise.all([entityStore.initialize(), eventStore.initialize()])
    const [entities, events] = await Promise.all([
      entityStore.getAllEntities(),
      eventStore.getLastLocalSyncTimestamp().then((since) => eventStore.getEventsSince(since))
    ])
    return {
      total: entities.length,
      pending: events.filter((event) => event.syncLevel === SyncLevel.LOCAL).length
    }
  } finally {
    await entityStore.closeConnection()
    await eventStore.closeConnection()
  }
}

/**
 * Sign a program out without opening it, so the program that is open stays open.
 * Works on the stored session, because the program's own store may be closed.
 */
export const endProgramSession = async (appId: string, authConfigs: AuthConfig[] = []) => {
  const authStorage = new IndexedDbAuthStorageAdapter(appId)
  await authStorage.initialize()
  const authManager = new AuthManager(authConfigs, '', authStorage)
  await authManager.initialize()
  await authManager.logout()
  await clearRefreshTokenForReauth(appId)
}

export const closeStore = async (appId: string) => {
  if (storeCache.has(appId)) {
    const store = storeCache.get(appId)
    await store.closeConnection()
    storeCache.delete(appId)
    eventStoreCache.delete(appId)
  }
}
