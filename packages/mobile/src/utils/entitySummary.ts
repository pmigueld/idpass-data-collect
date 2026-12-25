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

const INTERNAL_KEYS = new Set([
  'parentGuid',
  'entityName',
  'pendingProgramEnrolments',
  'enrolledPrograms',
  'rejectedPrograms',
  'submit',
])

const isInternalKey = (key: string): boolean => {
  if (key.startsWith('_') || key.startsWith('claim169_')) return true
  return INTERNAL_KEYS.has(key)
}

export const formatFieldLabel = (key: string): string => {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase())
}

const formatFieldValue = (raw: unknown): string | null => {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(raw) : null
  }
  if (typeof raw === 'boolean') {
    return raw ? 'Yes' : 'No'
  }
  if (Array.isArray(raw)) {
    const items = raw
      .map((item) => formatFieldValue(item))
      .filter((item): item is string => item !== null)
    return items.length > 0 ? items.join(', ') : null
  }
  if (typeof raw === 'object') {
    const entries = Object.entries(raw as Record<string, unknown>).filter(
      ([, v]) => v !== null && v !== undefined && v !== '',
    )
    if (entries.length === 0) return null
    return JSON.stringify(raw)
  }
  return String(raw)
}

export const extractEntitySummaryFields = (
  data: Record<string, unknown> | undefined,
): EntitySummaryField[] => {
  if (!data || typeof data !== 'object') return []

  const fields: EntitySummaryField[] = []
  for (const [key, raw] of Object.entries(data)) {
    if (isInternalKey(key)) continue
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
