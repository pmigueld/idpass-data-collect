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

import { Utils } from '@formio/js'

export interface EntitySummaryField {
  key: string
  label: string
  value: string
}

export interface EntitySummarySource {
  /** Form definitions of the program. */
  forms: Array<{ name: string; entityType?: string; formio?: unknown }>
  /** Name of the form the record is opened under. */
  openedAs: string
  /** Saved events of the record, in any order. */
  events: Array<{ type: string; timestamp: string; data: Record<string, unknown> }>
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

/** Components whose saved value is text, a number, a flag, a date or a list of those. */
const VALUE_TYPES = new Set([
  'textfield',
  'textarea',
  'number',
  'currency',
  'checkbox',
  'radio',
  'select',
  'tags',
  'email',
  'url',
  'phoneNumber',
  'day',
  'datetime',
  'time',
])

const ROW_TYPES = new Set(['datagrid', 'editgrid'])

/** Components whose saved value is keyed by the names of their declared parts. */
const GROUP_TYPES = new Set(['container', 'selectboxes', 'survey', ...ROW_TYPES])

const EQUALITY_OPERATORS = new Set(['isEqual', 'isNotEqual'])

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
  values?: unknown
  questions?: unknown
  conditional?: { when?: unknown; json?: unknown; conditions?: unknown } | null
  customConditional?: unknown
  logic?: unknown
}

type FormioComponent = Parameters<typeof Utils.checkCondition>[0]
type FormioForm = Parameters<typeof Utils.checkCondition>[3]

interface FormField {
  path: string
  type: string
  /** The component and every component around it, outermost first. */
  chain: FormComponent[]
}

type FieldKind = 'value' | 'group'

/** What one form says about the data it saves. Paths in neither are unknown to the form. */
interface FormVisibility {
  shown: Map<string, FieldKind>
  withheld: Set<string>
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

const listFields = (
  component: FormComponent,
  parentPath = '',
  parents: FormComponent[] = [],
): FormField[] => {
  const { key, type } = component
  const chain = [...parents, component]
  const holdsData =
    typeof key === 'string' &&
    typeof type === 'string' &&
    component.input !== false &&
    !LAYOUT_TYPES.has(type)
  const path = holdsData ? joinPath(parentPath, key) : parentPath
  return [
    ...(holdsData ? [{ path, type, chain }] : []),
    ...childComponents(component).flatMap((child) => listFields(child, path, chain)),
  ]
}

// `mask` is Form.io's "Hide Input" option; `inputMask` only formats the value.
const isRestrictedComponent = (component: FormComponent): boolean =>
  component.type === 'password' ||
  component.inputType === 'password' ||
  component.type === 'hidden' ||
  component.protected === true ||
  component.mask === true ||
  component.hidden === true

/** Fields the component's equality conditions read, or `null` for any other kind of condition. */
const equalityControllers = (component: FormComponent): string[] | null => {
  const { conditional, customConditional, logic } = component
  if (customConditional || (Array.isArray(logic) && logic.length > 0)) return null
  if (conditional?.when) return [String(conditional.when)]
  if (conditional?.json) return null
  const conditions = Array.isArray(conditional?.conditions) ? conditional.conditions : []
  const active = conditions.filter((condition) => condition?.component)
  return active.every((condition) => EQUALITY_OPERATORS.has(condition.operator))
    ? active.map((condition) => String(condition.component))
    : null
}

/**
 * Whether the saved data establishes that a field was displayed by its form.
 * Each field is decided once for this form and data. A condition that leads back
 * to a field still being decided stays withheld. Conditions in repeated rows
 * depend on the row, so they are left undecided like custom ones.
 */
const displayedFields = (
  fields: FormField[],
  form: FormComponent,
  data: Record<string, unknown>,
): ((field: FormField) => boolean) => {
  const decided = new Map<FormField, boolean>()
  const deciding = new Set<FormField>()

  const isDisplayed = (field: FormField): boolean => {
    const known = decided.get(field)
    if (known !== undefined) return known
    if (deciding.has(field)) return false
    deciding.add(field)
    const shown = field.chain.every((component, depth) => {
      const controllers = equalityControllers(component)
      if (controllers === null) return false
      if (controllers.length === 0) return true
      if (field.chain.slice(0, depth).some(({ type }) => ROW_TYPES.has(String(type)))) return false
      const controlled = controllers.every((path) => {
        const matches = fields.filter(
          (candidate) => candidate.path === path || candidate.path.endsWith(`.${path}`),
        )
        return matches.length > 0 && matches.every((match) => isDisplayed(match))
      })
      return (
        controlled &&
        Utils.checkCondition(
          component as FormioComponent,
          data,
          data,
          form as FormioForm,
          undefined,
        )
      )
    })
    deciding.delete(field)
    decided.set(field, shown)
    return shown
  }

  return isDisplayed
}

const declaredParts = ({ chain }: FormField): string[] => {
  const { type, values, questions } = chain[chain.length - 1]
  const parts = type === 'selectboxes' ? values : type === 'survey' ? questions : []
  return Array.isArray(parts) ? parts.map((part) => String(part?.value)) : []
}

const readFormVisibility = (
  formio: unknown,
  data: Record<string, unknown>,
): FormVisibility | null => {
  const form = formio as FormComponent | null | undefined
  if (!Array.isArray(form?.components)) return null

  const root: FormComponent = { components: form.components }
  const fields = listFields(root)
  const isDisplayed = displayedFields(fields, form, data)
  const visibility: FormVisibility = { shown: new Map(), withheld: new Set() }
  for (const field of fields) {
    const { path, type, chain } = field
    const kind = VALUE_TYPES.has(type) ? 'value' : GROUP_TYPES.has(type) ? 'group' : null
    if (!kind || chain.some(isRestrictedComponent) || !isDisplayed(field)) {
      visibility.withheld.add(path)
      continue
    }
    // A dotted key nests its value, which makes every leading segment a group.
    path
      .split('.')
      .slice(0, -1)
      .forEach((_, index, segments) => {
        const parent = segments.slice(0, index + 1).join('.')
        if (!visibility.shown.has(parent)) visibility.shown.set(parent, 'group')
      })
    visibility.shown.set(path, kind)
    for (const part of declaredParts(field)) visibility.shown.set(joinPath(path, part), 'value')
  }
  return visibility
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

const isScalar = (raw: unknown): boolean =>
  raw === null || typeof raw !== 'object' || raw instanceof Date

const formatScalar = (raw: unknown): string | null => {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || isBase64Blob(trimmed)) return null
    return truncateString(trimmed)
  }
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null
  if (typeof raw === 'boolean') return raw ? 'Yes' : 'No'
  return null
}

const countLabel = (count: number, unit: string): string | null =>
  count === 0 ? null : `${count} ${unit}${count === 1 ? '' : 's'}`

/** Formats a value whose path, and every nested path it counts, is shown by the form. */
const formatFieldValue = (
  raw: unknown,
  path: string,
  visibility: FormVisibility,
): string | null => {
  if (raw === null || raw === undefined || visibility.withheld.has(path)) return null
  const kind = visibility.shown.get(path)

  if (kind === 'value') {
    if (!Array.isArray(raw)) return formatScalar(raw)
    if (!raw.every(isScalar)) return null
    const items = raw.map(formatScalar).filter((item): item is string => item !== null)
    return items.length > 0 ? truncateString(items.join(', ')) : null
  }

  if (kind === 'group' && !isScalar(raw)) {
    if (Array.isArray(raw)) {
      const rows = raw.filter((row) => formatFieldValue(row, path, visibility) !== null)
      return countLabel(rows.length, 'item')
    }
    const entries = Object.entries(raw).filter(
      ([key, value]) =>
        !isExcludedKey(key) && formatFieldValue(value, joinPath(path, key), visibility) !== null,
    )
    return countLabel(entries.length, 'field')
  }
  return null
}

const isCreateEvent = ({ type }: { type: string }): boolean => type.startsWith('create-')

const isBlank = (value: unknown): boolean =>
  value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)

/**
 * Lists the entity values that can be shown inline. A value is shown only when the form
 * that first saved it declares it as displayable and no other form of the record withholds
 * it. Data that cannot be traced to a form definition is left out.
 *
 * The forms come from the events because each save replaces the entity's initial snapshot,
 * so the entity itself does not keep the form that created it.
 */
export const extractEntitySummaryFields = (
  data: Record<string, unknown> | undefined,
  { forms, openedAs, events }: EntitySummarySource,
): EntitySummaryField[] => {
  if (!data || typeof data !== 'object') return []

  // `individual` and `group` name an entity type. They select a form only when
  // one form has that type. Any other name has to be a form name.
  const resolveForm = (name: unknown) => {
    if (typeof name !== 'string' || name === '') return undefined
    const named = forms.find((candidate) => candidate.name === name)
    if (named) return named
    if (name !== 'individual' && name !== 'group') return undefined
    const typed = forms.filter((candidate) => candidate.entityType === name)
    return typed.length === 1 ? typed[0] : undefined
  }

  const visibilities = new Map<unknown, FormVisibility | null>()
  const visibilityOf = (name: unknown): FormVisibility | null => {
    if (!visibilities.has(name)) {
      visibilities.set(name, readFormVisibility(resolveForm(name)?.formio, data))
    }
    return visibilities.get(name) ?? null
  }

  const history = [...events].sort(
    (a, b) =>
      Number(isCreateEvent(b)) - Number(isCreateEvent(a)) || a.timestamp.localeCompare(b.timestamp),
  )
  const created = history.find(isCreateEvent)
  const opened = visibilityOf(openedAs)
  const creating = visibilityOf(created?.data.entityName)
  if (!opened || !creating) return []

  const withheld = new Set<string>()
  const remember = (visibility: FormVisibility | null) => {
    visibility?.withheld.forEach((path) => withheld.add(path))
  }
  remember(opened)
  remember(creating)
  remember(visibilityOf(data.entityName))
  history.forEach((event) => remember(visibilityOf(event.data.entityName)))

  const fields: EntitySummaryField[] = []
  for (const [key, raw] of Object.entries(data)) {
    if (isExcludedKey(key)) continue
    // An event whose form cannot be resolved is ignored, so it cannot hide a
    // value the creating form already established.
    const savedBy = history
      .filter((event) => !isBlank(event.data[key]))
      .map((event) => visibilityOf(event.data.entityName))
      .filter((visibility): visibility is FormVisibility => visibility !== null)
    const [origin] = savedBy
    if (!origin) continue
    const value = formatFieldValue(raw, key, { shown: origin.shown, withheld })
    if (value === null) continue
    fields.push({ key, label: formatFieldLabel(key), value })
  }
  return fields
}
