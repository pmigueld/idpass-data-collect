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

import { Capacitor } from '@capacitor/core'

export type SyncUrlIssueKind = 'loopback' | 'cleartext-http'

export interface SyncUrlDiagnostic {
  kind: SyncUrlIssueKind
  url: string
  message: string
}

export interface SyncUrlDiagnosticOptions {
  isNative?: boolean
  allowHttp?: boolean
}

export function isHttpAllowed(): boolean {
  return Boolean(import.meta.env.DEV || import.meta.env.VITE_ALLOW_HTTP === 'true')
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '0.0.0.0'
  )
}

export function diagnoseSyncServerUrl(
  url: string | undefined | null,
  options?: SyncUrlDiagnosticOptions,
): SyncUrlDiagnostic | null {
  const trimmed = url?.trim()
  if (!trimmed) {
    return null
  }

  let parsed: URL
  try {
    const withProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `http://${trimmed}`
    parsed = new URL(withProtocol)
  } catch {
    return null
  }

  const isNative = options?.isNative ?? Capacitor.isNativePlatform()
  const allowHttp = options?.allowHttp ?? isHttpAllowed()

  if (isNative && isLoopbackHost(parsed.hostname)) {
    return {
      kind: 'loopback',
      url: trimmed,
      message: `Sync server URL "${trimmed}" uses a loopback address (${parsed.hostname}), which cannot be reached from a mobile device. Set PUBLIC_BASE_URL to a reachable HTTPS address on the backend and re-import the program.`,
    }
  }

  if (parsed.protocol === 'http:' && !allowHttp) {
    return {
      kind: 'cleartext-http',
      url: trimmed,
      message: `Sync server URL "${trimmed}" uses cleartext HTTP, which is blocked in release builds. Configure an HTTPS PUBLIC_BASE_URL on the backend and re-import the program.`,
    }
  }

  return null
}

export function buildLoginNetworkErrorMessage(
  syncServerUrl: string | undefined | null,
  options?: SyncUrlDiagnosticOptions,
): string {
  const trimmed = syncServerUrl?.trim()
  const diagnostic = diagnoseSyncServerUrl(trimmed, options)
  if (diagnostic) {
    return diagnostic.message
  }

  if (trimmed) {
    return `Unable to reach sync server at "${trimmed}". Check that the server is running, reachable from this device's network, and configured to allow requests from this app.`
  }

  return 'Network connection failed. Please check your internet connection and verify the program sync server URL.'
}
