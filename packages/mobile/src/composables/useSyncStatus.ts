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

import { computed } from 'vue'
import { useNetworkStatus } from '@/composables/useNetworkStatus'
import { useSyncService } from '@/store/syncService'

/** `idle` means the counts are not known, so nothing can be claimed about them. */
export type UnifiedSyncState = 'offline' | 'syncing' | 'error' | 'idle' | 'pending' | 'synced'

export function useSyncStatus() {
  const { isOffline, updateNetworkStatus } = useNetworkStatus()
  const syncService = useSyncService()

  const state = computed<UnifiedSyncState>(() => {
    if (isOffline.value) return 'offline'
    if (syncService.isSyncing) return 'syncing'
    if (syncService.lastSyncError) return 'error'
    if (!syncService.countsLoaded) return 'idle'
    if (syncService.pendingCount > 0) return 'pending'
    return 'synced'
  })

  const label = computed(() => {
    switch (state.value) {
      case 'offline':
        return syncService.countsLoaded && syncService.pendingCount > 0
          ? `Offline · ${syncService.pendingCount} pending`
          : 'Offline'
      case 'syncing':
        return 'Syncing...'
      case 'error':
        return 'Sync error'
      case 'idle':
        return syncService.currentAppId ? 'Not available' : 'No program open'
      case 'pending':
        return `${syncService.pendingCount} pending`
      case 'synced':
      default:
        return 'Synced'
    }
  })

  const color = computed(() => {
    switch (state.value) {
      case 'offline':
        return 'warning'
      case 'syncing':
        return 'info'
      case 'error':
        return 'error'
      case 'idle':
        return undefined
      case 'pending':
        return 'info'
      case 'synced':
      default:
        return 'success'
    }
  })

  const icon = computed(() => {
    switch (state.value) {
      case 'offline':
        return 'mdi-wifi-off'
      case 'syncing':
        return 'mdi-sync'
      case 'error':
        return 'mdi-alert-circle-outline'
      case 'idle':
        return 'mdi-cloud-outline'
      case 'pending':
        return 'mdi-cloud-upload-outline'
      case 'synced':
      default:
        return 'mdi-check-circle-outline'
    }
  })

  return {
    state,
    label,
    color,
    icon,
    isOffline,
    isSyncing: computed(() => syncService.isSyncing),
    pendingCount: computed(() => syncService.pendingCount),
    lastSyncError: computed(() => syncService.lastSyncError),
    isSynced: computed(() => syncService.isSynced),
    updateNetworkStatus,
  }
}
