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

import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { store as entityStore } from '@/store'

const isDev = import.meta.env.DEV && import.meta.env.VITE_DEVELOP === 'true'

export interface SyncDebugDetail {
  requestUrl?: string
  requestPayload?: unknown
  responseStatus?: number
  responseBody?: unknown
  stack?: string
}

export interface SyncHistoryEntry {
  timestamp: string
  success: boolean
  error?: string
  debug?: SyncDebugDetail
}

export interface SyncResult {
  success: boolean
  /** Why this sync failed. */
  error?: string
  /** The user opened another program meanwhile, so the status no longer describes this sync. */
  outdated?: boolean
}

function extractDebugDetail(error: unknown): SyncDebugDetail | undefined {
  if (!isDev) return undefined

  const detail: SyncDebugDetail = {}
  const axiosErr = error as {
    config?: { url?: string; data?: unknown }
    response?: { status?: number; data?: unknown }
    stack?: string
  }

  if (axiosErr.config?.url) detail.requestUrl = axiosErr.config.url
  if (axiosErr.config?.data) {
    try {
      detail.requestPayload = typeof axiosErr.config.data === 'string'
        ? JSON.parse(axiosErr.config.data)
        : axiosErr.config.data
    } catch {
      detail.requestPayload = axiosErr.config.data
    }
  }
  if (axiosErr.response?.status) detail.responseStatus = axiosErr.response.status
  if (axiosErr.response?.data !== undefined) detail.responseBody = axiosErr.response.data
  if (axiosErr.stack) detail.stack = axiosErr.stack

  return Object.keys(detail).length > 0 ? detail : undefined
}

export const useSyncService = defineStore('syncService', () => {
  const isSyncing = ref(false)
  const lastSyncTime = ref<string | null>(null)
  const lastSyncError = ref<string | null>(null)
  const pendingCount = ref(0)
  const totalEntities = ref(0)
  const countsLoaded = ref(false)
  const syncHistory = ref<SyncHistoryEntry[]>([])
  const currentAppId = ref<string | null>(null)

  // Bumped whenever the open program changes, so a count or sync started for
  // the previous program cannot write into the next one's status.
  let session = 0

  // Counts are known only while the latest read is the one that succeeded.
  let latestRefresh = 0

  const isSynced = computed(() => countsLoaded.value && pendingCount.value === 0)

  const syncedCount = computed(() =>
    Math.max(totalEntities.value - pendingCount.value, 0)
  )

  /** Report on `appId` from now on, loading its counts whichever page opened it. */
  async function activate(appId: string) {
    if (currentAppId.value !== appId) {
      $reset()
      currentAppId.value = appId
    }
    await refreshCounts()
  }

  /** Read the counts again. Until that succeeds they are unknown, so call it after every write. */
  async function refreshCounts() {
    const startedIn = session
    const refresh = ++latestRefresh
    countsLoaded.value = false
    try {
      const [entities, unsynced] = await Promise.all([
        entityStore.getAllEntities(),
        entityStore.getUnsyncedEventsCount()
      ])
      if (startedIn !== session || refresh !== latestRefresh) return
      totalEntities.value = entities.length
      pendingCount.value = unsynced
      countsLoaded.value = true
    } catch (error) {
      console.error('Failed to refresh sync counts:', error)
    }
  }

  /** The status moved on without this sync, but the program's counts may have changed. */
  function outdatedResult(appId: string, error?: string): SyncResult {
    if (currentAppId.value === appId) void refreshCounts()
    return { success: false, error, outdated: true }
  }

  async function startSync(appId: string): Promise<SyncResult> {
    if (isSyncing.value) {
      return { success: false }
    }

    const startedIn = session
    currentAppId.value = appId
    isSyncing.value = true
    lastSyncError.value = null

    try {
      await entityStore.syncWithSyncServer()
      if (startedIn !== session) return outdatedResult(appId)
      lastSyncTime.value = new Date().toISOString()

      addHistoryEntry({ timestamp: lastSyncTime.value, success: true })
      await refreshCounts()
      return { success: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sync failed'
      if (startedIn !== session) return outdatedResult(appId, message)
      lastSyncError.value = message

      addHistoryEntry({
        timestamp: new Date().toISOString(),
        success: false,
        error: message,
        debug: extractDebugDetail(error)
      })
      return { success: false, error: message }
    } finally {
      if (startedIn === session) isSyncing.value = false
    }
  }

  function addHistoryEntry(entry: SyncHistoryEntry) {
    syncHistory.value = [entry, ...syncHistory.value].slice(0, 10)
  }

  function $reset() {
    session += 1
    isSyncing.value = false
    lastSyncTime.value = null
    lastSyncError.value = null
    pendingCount.value = 0
    totalEntities.value = 0
    countsLoaded.value = false
    syncHistory.value = []
    currentAppId.value = null
  }

  return {
    isSyncing,
    lastSyncTime,
    lastSyncError,
    pendingCount,
    totalEntities,
    countsLoaded,
    syncHistory,
    currentAppId,
    isSynced,
    syncedCount,
    activate,
    refreshCounts,
    startSync,
    $reset
  }
})
