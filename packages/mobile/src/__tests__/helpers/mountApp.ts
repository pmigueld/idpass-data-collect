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

import { createApp } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import App from '@/App.vue'
import appRouter from '@/router'
import { openProgram } from './fakeData'

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

// Vuetify positions open dialogs against the visual viewport, which jsdom lacks.
if (typeof globalThis.visualViewport === 'undefined') {
  globalThis.visualViewport = Object.assign(new EventTarget(), {
    width: 1024, height: 768, scale: 1, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0,
  }) as unknown as VisualViewport
}

const cleanups: Array<() => void> = []

export const unmountApps = () => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.innerHTML = ''
}

/**
 * Mount the real app shell on the app's own route table. Only the sign-in guard
 * is left out; like that guard, opening a program selects its records.
 */
export const mountApp = async (path: string) => {
  const router = createRouter({ history: createMemoryHistory(), routes: appRouter.options.routes })
  router.beforeEach((to) => {
    if (to.params.id) openProgram(to.params.id as string)
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  await router.push(path)

  const el = document.body.appendChild(document.createElement('div'))
  const app = createApp(App).use(pinia).use(createVuetify()).use(router)
  app.mount(el)
  cleanups.push(() => app.unmount())

  const text = (selector: string) =>
    document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? null

  return {
    router,
    path: () => router.currentRoute.value.path,
    title: () => text('.v-app-bar-title'),
    chip: () => text('[data-testid="sync-status-chip"]'),
    find: <T extends HTMLElement = HTMLElement>(selector: string) => {
      const found = document.querySelector<T>(selector)
      if (!found) throw new Error(`nothing matches ${selector}`)
      return found
    },
    button: (label: string) => {
      const found = [...document.querySelectorAll('button')].find(
        (button) => button.getAttribute('aria-label') === label || button.textContent?.trim() === label
      )
      if (!found) throw new Error(`no button named ${label}`)
      return found
    },
  }
}

export const press = (target: HTMLElement, key: string) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
