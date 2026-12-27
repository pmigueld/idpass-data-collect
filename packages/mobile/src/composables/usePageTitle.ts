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

import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'

export const DEFAULT_APP_TITLE = 'ID PASS DataCollect'

const current = ref<{ path: string; title: string } | null>(null)

/**
 * App-bar title set by the open view, e.g. the program or record name.
 *
 * A title belongs to the path it was set for. During a route transition the
 * leaving view stays mounted next to the entering one, and either can finish
 * loading late, so a view may only title its own path and nothing has to be
 * cleared when it unmounts.
 */
export function usePageTitle() {
  const route = useRoute()
  const ownPath = route.path

  const pageTitle = computed(() =>
    current.value?.path === route.path ? current.value.title : null
  )

  const setPageTitle = (title: string | null) => {
    if (route.path !== ownPath) return
    const trimmed = title?.trim()
    current.value = trimmed ? { path: ownPath, title: trimmed } : null
  }

  return { pageTitle, setPageTitle }
}
