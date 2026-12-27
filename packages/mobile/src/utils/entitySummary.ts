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

const PIN_TOKEN_PATTERN = /\bpin\d*\b/i

// An upper-case PIN token followed directly by lower-case text, e.g. "PINcode"
const PIN_ACRONYM_PATTERN = /(?:^|[^A-Z])PIN(?![A-Z])/

/** Form.io components that group fields visually without adding a data path segment. */
const LAYOUT_TYPES = new Set(['panel', 'columns', 'table', 'tabs', 'well', 'fieldset'])

interface FormComponent {
  key?: unknown
  type?: unknown
  input?: unknown
  inputType?: unknown
  protected?: unknown
  mask?: unknown
  hidden?: unknown
  components?: unknown
  columns?: unknown
  rows?: unknown
}

const DATA_URI_PATTERN = /^data:[^,]*;base64,/i

const RAW_BASE64_CHARSET = /^[A-Za-z0-9+/=_-]{64,}$/

const isBase64Blob = (raw: string): boolean => {
  // MIME encoders wrap base64 across lines
  const value = raw.replace(/\s*[\r\n]+\s*/g, '')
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
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
  return PIN_ACRONYM_PATTERN.test(key) || PIN_TOKEN_PATTERN.test(normalized)
}

const joinPath = (parent: string, key: string): string => (parent ? `${parent}.${key}` : key)

const childComponents = (component: FormComponent): FormComponent[] =>
  [component.components, component.columns, component.rows]
    .flatMap((children) => (Array.isArray(children) ? children.flat() : []))
    .filter((child): child is FormComponent => child !== null && typeof child === 'object')

// `mask` is Form.io's "Hide Input" option; `inputMask` only formats the value.
const isRestrictedComponent = (component: FormComponent): boolean =>
  component.type === 'password' ||
  component.inputType === 'password' ||
  component.type === 'hidden' ||
  component.protected === true ||
  component.mask === true ||
  component.hidden === true

/** Adds the data path of every restricted field; nested fields inherit from their parent. */
const collectRestrictedPaths = (
  component: FormComponent,
  parentPath: string,
  parentRestricted: boolean,
  paths: Set<string>,
): void => {
  const { key, type } = component
  const holdsData =
    typeof key === 'string' &&
    typeof type === 'string' &&
    component.input !== false &&
    !LAYOUT_TYPES.has(type)
  const path = holdsData ? joinPath(parentPath, key) : parentPath
  const restricted = parentRestricted || isRestrictedComponent(component)
  if (holdsData && restricted) paths.add(path)
  for (const child of childComponents(component)) {
    collectRestrictedPaths(child, path, restricted, paths)
  }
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

const visibleEntries = (
  raw: object,
  path: string,
  restrictedPaths: Set<string>,
): Array<[string, unknown]> =>
  Object.entries(raw).filter(([key, value]) => {
    const entryPath = joinPath(path, key)
    return (
      !isExcludedKey(key) &&
      !restrictedPaths.has(entryPath) &&
      hasNonEmptyContent(value, entryPath, restrictedPaths)
    )
  })

const hasNonEmptyContent = (
  raw: unknown,
  path: string,
  restrictedPaths: Set<string>,
): boolean => {
  if (raw === null || raw === undefined) return false
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 && !isBase64Blob(trimmed)
  }
  if (typeof raw === 'number') return Number.isFinite(raw)
  if (typeof raw === 'boolean') return true
  if (raw instanceof Date) return !Number.isNaN(raw.getTime())
  if (Array.isArray(raw)) {
    return raw.some((item) => hasNonEmptyContent(item, path, restrictedPaths))
  }
  if (typeof raw === 'object') return visibleEntries(raw, path, restrictedPaths).length > 0
  return false
}

const formatFieldValue = (
  raw: unknown,
  path: string,
  restrictedPaths: Set<string>,
): string | null => {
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
      const nonEmptyCount = raw.filter((item) =>
        hasNonEmptyContent(item, path, restrictedPaths),
      ).length
      if (nonEmptyCount === 0) return null
      return `${nonEmptyCount} ${nonEmptyCount === 1 ? 'item' : 'items'}`
    }
    const items = raw
      .map((item) => formatFieldValue(item, path, restrictedPaths))
      .filter((item): item is string => item !== null)
    return items.length > 0 ? truncateString(items.join(', ')) : null
  }
  if (typeof raw === 'object') {
    const fieldCount = visibleEntries(raw, path, restrictedPaths).length
    if (fieldCount === 0) return null
    return `${fieldCount} ${fieldCount === 1 ? 'field' : 'fields'}`
  }
  return truncateString(String(raw))
}

/**
 * Lists the entity values that can be shown inline. Field visibility comes from the
 * Form.io definitions; the key filters cover data without a matching component.
 */
export const extractEntitySummaryFields = (
  data: Record<string, unknown> | undefined,
  formDefinitions: unknown[] = [],
): EntitySummaryField[] => {
  if (!data || typeof data !== 'object') return []

  const restrictedPaths = new Set<string>()
  for (const definition of formDefinitions) {
    const components = (definition as FormComponent | null | undefined)?.components
    collectRestrictedPaths({ components }, '', false, restrictedPaths)
  }

  const fields: EntitySummaryField[] = []
  for (const [key, raw] of Object.entries(data)) {
    if (isExcludedKey(key) || restrictedPaths.has(key)) continue
    const value = formatFieldValue(raw, key, restrictedPaths)
    if (value === null) continue
    fields.push({
      key,
      label: formatFieldLabel(key),
      value,
    })
  }
  return fields
}
