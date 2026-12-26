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

import { describe, it, expect, vi } from 'vitest'

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: vi.fn(() => false),
  },
}))

import {
  buildLoginNetworkErrorMessage,
  diagnoseSyncServerUrl,
  isLoopbackHost,
} from '../syncUrlDiagnostics'

describe('syncUrlDiagnostics', () => {
  describe('isLoopbackHost', () => {
    it('identifies loopback hostnames', () => {
      expect(isLoopbackHost('localhost')).toBe(true)
      expect(isLoopbackHost('LOCALHOST')).toBe(true)
      expect(isLoopbackHost('127.0.0.1')).toBe(true)
      expect(isLoopbackHost('::1')).toBe(true)
      expect(isLoopbackHost('[::1]')).toBe(true)
      expect(isLoopbackHost('0.0.0.0')).toBe(true)
      expect(isLoopbackHost('sync.example.org')).toBe(false)
    })
  })

  describe('diagnoseSyncServerUrl', () => {
    it('flags loopback hosts on native platforms', () => {
      const result = diagnoseSyncServerUrl('http://localhost:3000', {
        isNative: true,
        allowHttp: true,
      })
      expect(result?.kind).toBe('loopback')
      expect(result?.message).toContain('http://localhost:3000')
      expect(result?.message).toContain('PUBLIC_BASE_URL')
    })

    it('flags cleartext http:// when allowHttp is false', () => {
      const result = diagnoseSyncServerUrl('http://192.168.1.10:3000', {
        isNative: true,
        allowHttp: false,
      })
      expect(result?.kind).toBe('cleartext-http')
      expect(result?.message).toContain('http://192.168.1.10:3000')
      expect(result?.message).toContain('HTTPS')
    })

    it('returns null for https:// public URLs (case-insensitive)', () => {
      const lower = diagnoseSyncServerUrl('https://sync.example.org', {
        isNative: true,
        allowHttp: false,
      })
      const upper = diagnoseSyncServerUrl('HTTPS://sync.example.org', {
        isNative: true,
        allowHttp: false,
      })
      expect(lower).toBeNull()
      expect(upper).toBeNull()
    })
  })

  describe('buildLoginNetworkErrorMessage', () => {
    it('returns loopback diagnostic when native device targets localhost', () => {
      const msg = buildLoginNetworkErrorMessage('http://127.0.0.1:3000', {
        isNative: true,
        allowHttp: true,
      })
      expect(msg).toContain('http://127.0.0.1:3000')
      expect(msg).toContain('PUBLIC_BASE_URL')
    })

    it('returns cleartext HTTP diagnostic when release build targets http://', () => {
      const msg = buildLoginNetworkErrorMessage('http://sync.lan:3000', {
        isNative: true,
        allowHttp: false,
      })
      expect(msg).toContain('http://sync.lan:3000')
      expect(msg).toContain('cleartext HTTP')
    })

    it('returns generic unreachable message naming syncServerUrl for https://', () => {
      const msg = buildLoginNetworkErrorMessage('https://sync.example.org', {
        isNative: true,
        allowHttp: false,
      })
      expect(msg).toContain('https://sync.example.org')
      expect(msg).toContain('Unable to reach sync server')
    })
  })
})
