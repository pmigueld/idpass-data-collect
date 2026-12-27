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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const network = vi.hoisted(() => ({
  online: true,
  probe: null as (() => Promise<boolean>) | null,
  listeners: new Set<(online: boolean) => void>(),
}))

vi.mock('@/utils/networkUtils', () => ({
  isOnline: async () => (network.probe ? network.probe() : network.online),
  onNetworkChange: (listener: (online: boolean) => void) => {
    network.listeners.add(listener)
    return () => network.listeners.delete(listener)
  },
}))

import { useNetworkStatus } from '@/composables/useNetworkStatus'

const goOnline = (online: boolean) => {
  network.online = online
  network.listeners.forEach((listener) => listener(online))
}

const settle = () => new Promise((resolve) => setTimeout(resolve))

const mountUser = () => {
  let status!: ReturnType<typeof useNetworkStatus>
  const app = createApp({
    setup() {
      status = useNetworkStatus()
      return () => null
    },
  })
  app.mount(document.createElement('div'))
  return { status, unmount: () => app.unmount() }
}

describe('useNetworkStatus', () => {
  const open: Array<() => void> = []
  const mount = () => {
    const user = mountUser()
    open.push(user.unmount)
    return user
  }

  beforeEach(() => {
    network.online = true
    network.probe = null
  })

  afterEach(() => {
    open.splice(0).forEach((unmount) => unmount())
  })

  it('gives every component the same status from a single listener', async () => {
    const header = mount()
    const page = mount()
    await settle()
    expect(network.listeners.size).toBe(1)

    goOnline(false)
    expect(header.status.isOffline.value).toBe(true)
    expect(page.status.isOffline.value).toBe(true)

    network.online = true
    await page.status.updateNetworkStatus()
    expect(header.status.isOffline.value).toBe(false)
  })

  it('keeps listening until the last component is gone', async () => {
    const first = mountUser()
    const second = mountUser()
    await settle()

    first.unmount()
    expect(network.listeners.size).toBe(1)
    goOnline(false)
    expect(second.status.isOffline.value).toBe(true)

    second.unmount()
    expect(network.listeners.size).toBe(0)
  })

  describe('with a check still running', () => {
    /** Starts a check that answers only when told to. */
    const slowCheck = (update: () => Promise<void>) => {
      let answer!: (online: boolean) => void
      network.probe = () => new Promise((resolve) => (answer = resolve))
      const done = update()
      network.probe = null
      return (online: boolean) => {
        answer(online)
        return done
      }
    }

    it('keeps the status of a network event that came after it', async () => {
      const { status } = mount()
      await settle()
      const answer = slowCheck(status.updateNetworkStatus)

      goOnline(false)
      await answer(true)
      expect(status.isOffline.value).toBe(true)
    })

    it('keeps the answer of a later check', async () => {
      const { status } = mount()
      await settle()
      const answer = slowCheck(status.updateNetworkStatus)

      network.online = false
      await status.updateNetworkStatus()
      await answer(true)
      expect(status.isOffline.value).toBe(true)
    })
  })

  it('leaves no listener behind when a component closes before the first check returns', async () => {
    mountUser().unmount()
    await settle()
    expect(network.listeners.size).toBe(0)
  })

  it('reads the shared status outside a component without subscribing or warning', async () => {
    const { isOffline } = useNetworkStatus()
    expect(network.listeners.size).toBe(0)
    expect(console.warn).not.toHaveBeenCalled()

    mount()
    await settle()
    goOnline(false)
    expect(isOffline.value).toBe(true)
  })
})
