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

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockExec, mockFindOne } = vi.hoisted(() => {
  const exec = vi.fn()
  return {
    mockExec: exec,
    mockFindOne: vi.fn(() => ({ exec })),
  }
})

vi.mock('@/database', () => ({
  getDatabase: vi.fn(() =>
    Promise.resolve({
      collections: {
        tenantapps: {
          findOne: mockFindOne,
        },
      },
    }),
  ),
}))

import { getSyncServerUrlByAppId, invalidateSyncServerUrlCache } from '../getSyncServerByAppId'

describe('getSyncServerUrlByAppId', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    invalidateSyncServerUrlCache()
  })

  it('caches the resolved syncServerUrl per appId', async () => {
    mockExec.mockResolvedValueOnce({ syncServerUrl: 'https://sync-a.example.org' })

    const first = await getSyncServerUrlByAppId('app-1')
    const second = await getSyncServerUrlByAppId('app-1')

    expect(first).toBe('https://sync-a.example.org')
    expect(second).toBe('https://sync-a.example.org')
    expect(mockFindOne).toHaveBeenCalledTimes(1)
  })

  it('invalidates a single appId without clearing other entries', async () => {
    mockExec
      .mockResolvedValueOnce({ syncServerUrl: 'https://old-a.example.org' })
      .mockResolvedValueOnce({ syncServerUrl: 'https://keep-b.example.org' })
      .mockResolvedValueOnce({ syncServerUrl: 'https://new-a.example.org' })

    expect(await getSyncServerUrlByAppId('app-a')).toBe('https://old-a.example.org')
    expect(await getSyncServerUrlByAppId('app-b')).toBe('https://keep-b.example.org')

    invalidateSyncServerUrlCache('app-a')

    expect(await getSyncServerUrlByAppId('app-a')).toBe('https://new-a.example.org')
    expect(await getSyncServerUrlByAppId('app-b')).toBe('https://keep-b.example.org')
    expect(mockFindOne).toHaveBeenCalledTimes(3)
  })

  it('clears the entire cache when called without arguments', async () => {
    mockExec
      .mockResolvedValueOnce({ syncServerUrl: 'https://old-a.example.org' })
      .mockResolvedValueOnce({ syncServerUrl: 'https://old-b.example.org' })
      .mockResolvedValueOnce({ syncServerUrl: 'https://new-a.example.org' })
      .mockResolvedValueOnce({ syncServerUrl: 'https://new-b.example.org' })

    await getSyncServerUrlByAppId('app-a')
    await getSyncServerUrlByAppId('app-b')

    invalidateSyncServerUrlCache()

    expect(await getSyncServerUrlByAppId('app-a')).toBe('https://new-a.example.org')
    expect(await getSyncServerUrlByAppId('app-b')).toBe('https://new-b.example.org')
    expect(mockFindOne).toHaveBeenCalledTimes(4)
  })
})
