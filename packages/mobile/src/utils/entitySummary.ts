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
import cloneDeep from 'lodash/cloneDeep'

export const HIDDEN_VALUE = '[hidden]'

export interface EntitySummaryField {
  key: string
  label: string
  value: string
}

export interface EntityFormDefinition {
  name: string
  entityType?: string
  formio?: unknown
  version?: string
}

export interface EntitySummaryEvent {
  type: string
  timestamp: string
  data: Record<string, unknown>
  formVersion?: string | null
}

export interface EntitySummarySource {
  /** Active form definitions of the program. */
  forms: EntityFormDefinition[]
  /** Archived definitions of forms replaced or removed from the program. */
  entityFormHistory?: EntityFormDefinition[]
  /** Name of the form the record is opened under. */
  openedAs: string
  /** Version captured with the current record, when known. */
  formVersion?: string | null
  /** Current record data; event redaction evaluates visibility against it when present. */
  currentData?: Record<string, unknown>
  /** Saved events of the record, in any order. */
  events: EntitySummaryEvent[]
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

/** Application metadata that is not an answer from a form. */
const SYSTEM_FIELD_KEYS = new Set([
  'id',
  'guid',
  'entityGuid',
  'parentGuid',
  'externalId',
  'individualGuid',
  'targetGuid',
  'type',
  'entityType',
  'version',
  'schemaVersion',
  'formVersion',
  'timestamp',
  'lastUpdated',
  'createdAt',
  'updatedAt',
  'userId',
  'syncLevel',
  'sync_status',
  'syncStatus',
  'status',
  'entityName',
])

/** Event metadata that stays visible at the root of an event record. */
const EVENT_METADATA_KEYS = new Set([
  'id',
  'guid',
  'entityGuid',
  'type',
  'timestamp',
  'userId',
  'syncLevel',
  'schemaVersion',
  'formVersion',
  'createdAt',
  'updatedAt',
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

const resolveVersionedForm = (
  forms: EntityFormDefinition[],
  historyForms: EntityFormDefinition[],
  name: string,
  version?: string | null,
): EntityFormDefinition | undefined => {
  if (version) {
    const activeMatch = forms.find((form) => form.name === name && form.version === version)
    if (activeMatch) return activeMatch
    const historyMatch = historyForms.find((form) => form.name === name && form.version === version)
    if (historyMatch) return historyMatch
  }
  return (
    forms.find((form) => form.name === name) ??
    historyForms.filter((form) => form.name === name).pop()
  )
}

const resolveFormDefinition = (
  forms: EntityFormDefinition[],
  historyForms: EntityFormDefinition[],
  name: unknown,
  version?: string | null,
): EntityFormDefinition | undefined => {
  if (typeof name !== 'string' || name === '') return undefined
  const all = [...forms, ...historyForms]
  if (all.some((candidate) => candidate.name === name)) {
    return resolveVersionedForm(forms, historyForms, name, version)
  }
  if (name !== 'individual' && name !== 'group') return undefined
  const typedNames = new Set(
    all.filter((candidate) => candidate.entityType === name).map((candidate) => candidate.name),
  )
  if (typedNames.size !== 1) return undefined
  const [typedName] = [...typedNames]
  return resolveVersionedForm(forms, historyForms, typedName, version)
}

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
  source: EntitySummarySource,
): EntitySummaryField[] => {
  if (!data || typeof data !== 'object') return []

  const context = buildRedactionContext(data, source)
  const created = context.history.find(isCreateEvent)
  const creating = context.visibilityOf(created?.data?.entityName, created?.formVersion)
  if (!context.opened || !creating) return []

  const fields: EntitySummaryField[] = []
  for (const [key, raw] of Object.entries(data)) {
    if (isExcludedKey(key)) continue
    const firstSave = context.history.find((entry) => !isBlank(entry.data?.[key]))
    const origin = context.visibilityOf(firstSave?.data?.entityName, firstSave?.formVersion)
    if (!origin) continue
    const value = formatFieldValue(raw, key, { shown: origin.shown, withheld: context.withheld })
    if (value === null) continue
    fields.push({ key, label: formatFieldLabel(key), value })
  }
  return fields
}

const sortHistory = (events: EntitySummaryEvent[]): EntitySummaryEvent[] =>
  [...events].sort(
    (a, b) =>
      Number(isCreateEvent(b)) - Number(isCreateEvent(a)) ||
      String(a.timestamp).localeCompare(String(b.timestamp)),
  )

interface RedactionContext {
  history: EntitySummaryEvent[]
  visibilityOf: (name: unknown, version?: string | null) => FormVisibility | null
  opened: FormVisibility | null
  withheld: Set<string>
  declared: Set<string>
}

const buildRedactionContext = (
  data: Record<string, unknown>,
  source: EntitySummarySource,
): RedactionContext => {
  const { forms, entityFormHistory = [], openedAs, events, formVersion } = source
  const conditionData = source.currentData ?? data
  const history = sortHistory(events)
  const visibilities = new Map<EntityFormDefinition, FormVisibility | null>()

  const visibilityFor = (definition: EntityFormDefinition): FormVisibility | null => {
    if (!visibilities.has(definition)) {
      visibilities.set(definition, readFormVisibility(definition.formio, conditionData))
    }
    return visibilities.get(definition) ?? null
  }

  const withheld = new Set<string>()
  const declared = new Set<string>()
  const remember = (definition: EntityFormDefinition): FormVisibility | null => {
    const visibility = visibilityFor(definition)
    if (!visibility) return null
    visibility.shown.forEach((_, path) => declared.add(path))
    visibility.withheld.forEach((path) => {
      declared.add(path)
      withheld.add(path)
    })
    return visibility
  }

  const visibilityOf = (name: unknown, version?: string | null): FormVisibility | null => {
    const definition = resolveFormDefinition(forms, entityFormHistory, name, version)
    if (!definition) return null
    const visibility = remember(definition)
    if (!visibility) return null
    const versions = [...forms, ...entityFormHistory].filter(
      (candidate) => candidate.name === definition.name,
    )
    versions.forEach((candidate) => remember(candidate))
    return visibility
  }

  const created = history.find(isCreateEvent)
  const opened = visibilityOf(openedAs, formVersion)
  visibilityOf(created?.data?.entityName, created?.formVersion)
  visibilityOf(data.entityName, formVersion)
  visibilityOf(conditionData.entityName, formVersion)
  history.forEach((entry) => visibilityOf(entry.data?.entityName, entry.formVersion))

  return { history, visibilityOf, opened, withheld, declared }
}

const isPathWithheld = (path: string, withheld: Set<string>): boolean => {
  if (withheld.has(path)) return true
  let parent = path
  while (parent.includes('.')) {
    parent = parent.slice(0, parent.lastIndexOf('.'))
    if (withheld.has(parent)) return true
  }
  return false
}

function redactObject(
  raw: Record<string, unknown>,
  basePath: string,
  visibility: FormVisibility,
  withheld: Set<string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    result[key] = redactField(value, joinPath(basePath, key), key, visibility, withheld)
  }
  return result
}

function redactField(
  raw: unknown,
  path: string,
  key: string,
  visibility: FormVisibility,
  withheld: Set<string>,
): unknown {
  if (isPathWithheld(path, withheld)) return HIDDEN_VALUE
  if (isExcludedKey(key)) return HIDDEN_VALUE
  const kind = visibility.shown.get(path)

  if (kind === 'value') {
    if (isScalar(raw)) return cloneDeep(raw)
    if (Array.isArray(raw)) {
      return raw.map((item) => (isScalar(item) ? cloneDeep(item) : HIDDEN_VALUE))
    }
    return HIDDEN_VALUE
  }

  if (kind === 'group') {
    if (Array.isArray(raw)) {
      return raw.map((row) =>
        row !== null && typeof row === 'object' && !Array.isArray(row) && !(row instanceof Date)
          ? redactObject(row as Record<string, unknown>, path, visibility, withheld)
          : HIDDEN_VALUE,
      )
    }
    if (raw !== null && typeof raw === 'object' && !(raw instanceof Date)) {
      return redactObject(raw as Record<string, unknown>, path, visibility, withheld)
    }
    return HIDDEN_VALUE
  }

  return HIDDEN_VALUE
}

const redactDataObject = (
  raw: Record<string, unknown>,
  source: EntitySummarySource,
): Record<string, unknown> => {
  const context = buildRedactionContext(raw, source)
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    const isSystem = SYSTEM_FIELD_KEYS.has(key)
    const isDeclared = context.declared.has(key)

    // Application metadata stays visible only as scalar values not declared by a form.
    if (isSystem && !isDeclared) {
      result[key] = isScalar(value) ? cloneDeep(value) : HIDDEN_VALUE
      continue
    }
    if (!context.opened) {
      result[key] = HIDDEN_VALUE
      continue
    }
    if (isPathWithheld(key, context.withheld)) {
      result[key] = HIDDEN_VALUE
      continue
    }
    if (!isSystem && isExcludedKey(key)) {
      result[key] = HIDDEN_VALUE
      continue
    }
    const firstSave = context.history.find((entry) => !isBlank(entry.data?.[key]))
    if (!firstSave) {
      result[key] = HIDDEN_VALUE
      continue
    }
    const origin = context.visibilityOf(firstSave.data?.entityName, firstSave.formVersion)
    result[key] = origin
      ? redactField(value, key, key, origin, context.withheld)
      : HIDDEN_VALUE
  }
  return result
}

/** Clones record data with restricted and untraceable values replaced by a marker. */
export const redactEntityData = (
  data: Record<string, unknown> | undefined,
  source: EntitySummarySource,
): Record<string, unknown> => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  return redactDataObject(data, source)
}

/** Clones an event with every data copy redacted and its own metadata kept. */
export const redactEvent = (
  event: Record<string, unknown>,
  source: EntitySummarySource,
): Record<string, unknown> => {
  const rawData = event.data
  const hasObjectData =
    rawData !== null && typeof rawData === 'object' && !Array.isArray(rawData)
  const data = hasObjectData ? (rawData as Record<string, unknown>) : {}
  const eventSource = source.events.some((entry) => (entry as unknown) === event)
    ? source
    : {
        ...source,
        events: [...source.events, event as unknown as EntitySummaryEvent],
      }
  const redactedData = redactDataObject(data, eventSource)
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(event)) {
    if (key === 'data') {
      result[key] = hasObjectData ? redactedData : HIDDEN_VALUE
      continue
    }
    if (EVENT_METADATA_KEYS.has(key) && isScalar(value)) {
      result[key] = cloneDeep(value)
      continue
    }
    result[key] = HIDDEN_VALUE
  }
  return result
}

const isEventRecord = (value: Record<string, unknown>): boolean =>
  typeof value.timestamp === 'string' &&
  typeof value.type === 'string' &&
  value.data !== null &&
  typeof value.data === 'object' &&
  !Array.isArray(value.data)

const collectEventRecords = (
  value: unknown,
  found: EntitySummaryEvent[],
  seen: WeakSet<object>,
): void => {
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    value.forEach((item) => collectEventRecords(item, found, seen))
    return
  }
  const record = value as Record<string, unknown>
  if (isEventRecord(record)) found.push(record as unknown as EntitySummaryEvent)
  Object.values(record).forEach((child) => collectEventRecords(child, found, seen))
}

/**
 * Clones a sync diagnostic payload, redacting any event data it contains.
 * Diagnostics have no current record snapshot, so conditions use each event's own data.
 */
export const redactSyncPayload = (
  payload: unknown,
  forms: EntityFormDefinition[],
  entityFormHistory: EntityFormDefinition[] = [],
): unknown => {
  const events: EntitySummaryEvent[] = []
  collectEventRecords(payload, events, new WeakSet<object>())

  const redactValue = (value: unknown, allowSystemMetadata: boolean): unknown => {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, false))
    }
    if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
      const record = value as Record<string, unknown>
      if (isEventRecord(record)) {
        const data = record.data as Record<string, unknown>
        const entityName = data.entityName
        return redactEvent(record, {
          forms,
          entityFormHistory,
          openedAs: typeof entityName === 'string' ? entityName : '',
          formVersion: typeof record.formVersion === 'string' ? record.formVersion : undefined,
          events,
        })
      }
      const result: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(record)) {
        if (allowSystemMetadata && SYSTEM_FIELD_KEYS.has(key)) {
          result[key] = isScalar(child) ? cloneDeep(child) : redactValue(child, false)
        } else if (isExcludedKey(key)) {
          result[key] = HIDDEN_VALUE
        } else if (child !== null && typeof child === 'object') {
          result[key] = redactValue(child, false)
        } else {
          result[key] = HIDDEN_VALUE
        }
      }
      return result
    }
    return HIDDEN_VALUE
  }

  return redactValue(payload, true)
}
