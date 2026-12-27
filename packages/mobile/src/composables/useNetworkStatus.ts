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

import { getCurrentScope, onScopeDispose, ref } from 'vue'
import { isOnline, onNetworkChange } from '@/utils/networkUtils'

const isOffline = ref(false)
let subscribers = 0
let stopListening: (() => void) | null = null

// Bumped by every probe and network event, so a slow probe cannot undo newer news.
let latestReading = 0

const updateNetworkStatus = async () => {
  const reading = ++latestReading
  const online = await isOnline()
  if (reading === latestReading) isOffline.value = !online
}

/**
 * Network status shared by the whole app: one ref and one listener, kept for as
 * long as any component uses it.
 */
export function useNetworkStatus() {
  if (getCurrentScope()) {
    subscribers += 1
    if (!stopListening) {
      stopListening = onNetworkChange((online) => {
        latestReading += 1
        isOffline.value = !online
      })
      void updateNetworkStatus()
    }

    onScopeDispose(() => {
      subscribers -= 1
      if (subscribers === 0) {
        stopListening?.()
        stopListening = null
      }
    })
  }

  return {
    isOffline,
    updateNetworkStatus,
  }
}
