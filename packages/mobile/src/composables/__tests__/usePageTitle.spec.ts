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

import { createApp, effectScope } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { describe, expect, it } from 'vitest'
import { usePageTitle } from '@/composables/usePageTitle'

const page = { render: () => null }

/** Each `openView()` stands for one mounted view; views overlap during a route transition. */
const setup = async (start: string) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:path(.*)*', component: page }],
  })
  await router.push(start)
  const app = createApp(page).use(router)
  const openView = () => {
    const scope = effectScope()
    const view = scope.run(() => app.runWithContext(() => usePageTitle()))!
    return { ...view, close: () => scope.stop() }
  }
  const header = openView()
  return { router, openView, title: () => header.pageTitle.value }
}

describe('usePageTitle', () => {
  it('keeps the new view\'s title when the leaving view finishes loading after it', async () => {
    const { router, openView, title } = await setup('/app/a')
    const leaving = openView()
    leaving.setPageTitle('Program A')
    expect(title()).toBe('Program A')

    await router.push('/app/a/household')
    expect(title()).toBeNull()
    openView().setPageTitle('Household')
    leaving.setPageTitle('Program A, loaded late')
    leaving.setPageTitle(null)

    expect(title()).toBe('Household')
  })

  it('ignores a title that arrives after moving to a page that sets none', async () => {
    const { router, openView, title } = await setup('/app/b')
    const leaving = openView()

    await router.push('/settings')
    leaving.setPageTitle('Program B')

    expect(title()).toBeNull()
  })

  it('ignores an earlier view of the same path that finishes loading late', async () => {
    const { router, openView, title } = await setup('/app/a/household/h1/detail')
    const earlier = openView()

    await router.push('/app/a/household/h1/edit')
    earlier.close()
    await router.push('/app/a/household/h1/detail')
    openView().setPageTitle('Alicia')
    earlier.setPageTitle('Alice')

    expect(title()).toBe('Alicia')
  })

  it('releases the title when its view closes', async () => {
    const { openView, title } = await setup('/app/a')
    const earlier = openView()
    earlier.setPageTitle('Program A')

    earlier.close()
    expect(title()).toBeNull()

    const later = openView()
    later.setPageTitle('Program A, renamed')
    earlier.close()
    expect(title()).toBe('Program A, renamed')
  })

  it('falls back to the route title when the view has no name to show', async () => {
    const { openView, title } = await setup('/app/c')
    const view = openView()
    view.setPageTitle('  Program C  ')
    expect(title()).toBe('Program C')

    view.setPageTitle('   ')
    expect(title()).toBeNull()
  })
})
