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

export interface EntitySummaryField {
  key: string
  label: string
  value: string
}

const MAX_VALUE_LENGTH = 120

const INTERNAL_KEYS = new Set([
  'parentGuid',
  'entityName',
  'pendingProgramEnrolments',
  'enrolledPrograms',
  'rejectedPrograms',
  'sync_status',
  'changeRequest',
  'changeRequests',
  'submit',
])

const SENSITIVE_KEY_PATTERN =
  /password|passwd|secret|token|passcode|credential|biometric|fingerprint|iris|private_?key|api_?key/i

const PIN_TOKEN_PATTERN = /\bpin\b/i

const DATA_URI_PATTERN = /^data:[^,]*;base64,/i

const RAW_BASE64_CHARSET = /^[A-Za-z0-9+/=_-]{64,}$/

const isBase64Blob = (value: string): boolean => {
  if (DATA_URI_PATTERN.test(value)) return true
  if (!RAW_BASE64_CHARSET.test(value)) return false
  // Require mixed character classes so plain repeated-letter strings are not misclassified
  const hasUpper = /[A-Z]/.test(value)
  const hasLower = /[a-z]/.test(value)
  const hasDigitOrSymbol = /[0-9+/=]/.test(value)
  return hasUpper && hasLower && hasDigitOrSymbol
}

const isExcludedKey = (key: string): boolean => {
  if (key.startsWith('_') || key.startsWith('claim169_')) return true
  if (INTERNAL_KEYS.has(key)) return true
  if (SENSITIVE_KEY_PATTERN.test(key)) return true
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
  if (PIN_TOKEN_PATTERN.test(normalized)) return true
  return false
}

export const formatFieldLabel = (key: string): string => {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase())
}

const truncateString = (value: string): string => {
  if (value.length <= MAX_VALUE_LENGTH) return value
  return `${value.slice(0, MAX_VALUE_LENGTH - 1)}…`
}

const hasNonEmptyContent = (raw: unknown): boolean => {
  if (raw === null || raw === undefined) return false
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 && !isBase64Blob(trimmed)
  }
  if (typeof raw === 'number') return Number.isFinite(raw)
  if (typeof raw === 'boolean') return true
  if (raw instanceof Date) return !Number.isNaN(raw.getTime())
  if (Array.isArray(raw)) return raw.some((item) => hasNonEmptyContent(item))
  if (typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).some(
      ([k, v]) => !isExcludedKey(k) && hasNonEmptyContent(v),
    )
  }
  return false
}

const formatFieldValue = (raw: unknown): string | null => {
  if (raw === null || raw === undefined) return null
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || isBase64Blob(trimmed)) return null
    return truncateString(trimmed)
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(raw) : null
  }
  if (typeof raw === 'boolean') {
    return raw ? 'Yes' : 'No'
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null
    const hasObjectItems = raw.some((item) => item !== null && typeof item === 'object' && !(item instanceof Date))
    if (hasObjectItems) {
      const nonEmptyCount = raw.filter((item) => hasNonEmptyContent(item)).length
      if (nonEmptyCount === 0) return null
      return `${nonEmptyCount} ${nonEmptyCount === 1 ? 'item' : 'items'}`
    }
    const items = raw
      .map((item) => formatFieldValue(item))
      .filter((item): item is string => item !== null)
    return items.length > 0 ? truncateString(items.join(', ')) : null
  }
  if (typeof raw === 'object') {
    const nonEmptyEntries = Object.entries(raw as Record<string, unknown>).filter(
      ([k, v]) => !isExcludedKey(k) && hasNonEmptyContent(v),
    )
    if (nonEmptyEntries.length === 0) return null
    return `${nonEmptyEntries.length} ${nonEmptyEntries.length === 1 ? 'field' : 'fields'}`
  }
  return truncateString(String(raw))
}

export const extractEntitySummaryFields = (
  data: Record<string, unknown> | undefined,
): EntitySummaryField[] => {
  if (!data || typeof data !== 'object') return []

  const fields: EntitySummaryField[] = []
  for (const [key, raw] of Object.entries(data)) {
    if (isExcludedKey(key)) continue
    const value = formatFieldValue(raw)
    if (value === null) continue
    fields.push({
      key,
      label: formatFieldLabel(key),
      value,
    })
  }
  return fields
}
