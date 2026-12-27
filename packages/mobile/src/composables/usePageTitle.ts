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

import { computed, getCurrentScope, onScopeDispose, shallowRef } from 'vue'
import { useRoute } from 'vue-router'

export const DEFAULT_APP_TITLE = 'ID PASS DataCollect'

const current = shallowRef<{ owner: symbol; path: string; title: string } | null>(null)

/**
 * App-bar title set by the open view, e.g. the program or record name.
 *
 * A title belongs to one opened view and its path. Either side of a route
 * change can finish loading late, and the same path can be opened again before
 * its earlier view has loaded, so a view may only title its own path while it
 * is open. Closing the view releases its title.
 */
export function usePageTitle() {
  const route = useRoute()
  const ownPath = route.path
  const owner = Symbol(ownPath)
  let closed = false

  if (getCurrentScope()) {
    onScopeDispose(() => {
      closed = true
      if (current.value?.owner === owner) current.value = null
    })
  }

  const pageTitle = computed(() =>
    current.value?.path === route.path ? current.value.title : null
  )

  const setPageTitle = (title: string | null) => {
    if (closed || route.path !== ownPath) return
    const trimmed = title?.trim()
    current.value = trimmed ? { owner, path: ownPath, title: trimmed } : null
  }

  return { pageTitle, setPageTitle }
}
