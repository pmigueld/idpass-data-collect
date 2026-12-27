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

import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { getApp, getApps as getAppsApi, createApp as createAppApi, updateApp as updateAppApi, type FieldMapping, type AppProgram, type Claim169Config, type InjiConfig } from '@/api'
import { ensureSubmitButton } from '@/formio/submitButton'
import type { OpenSppV2Field } from '@/api/opensppV2'
import { nextProgramVersion as programVersionAfter } from '@/utils/programVersion'
import {
  bumpFormVersion,
  canonicalizeJson,
  computeFormHash,
  isNewerProgramVersion,
  sha256Hex,
  type ExternalSyncField,
  type VersionBumpLevel,
} from '@idpass/data-collect-core'

// Types
export interface EntityForm {
  name: string
  title: string
  dependsOn: string
  entityType: '' | 'group' | 'individual' | 'record'
  nameField: string
  formio: unknown
  version?: string
  formHash?: string
}

export interface ExternalSync {
  type?: string
  url: string
  /** @deprecated Use adapterConfig instead */
  extraFields: ExternalSyncField[]
  /** Typed adapter configuration */
  adapterConfig?: Record<string, string | number | boolean>
  fieldMappings?: FieldMapping[]
}

export interface AuthConfig {
  type: string
  fields: Record<string, string>
}

export interface SelfServiceConfig {
  enabled: boolean
  authMethods: string[]
  allowedForms: string[]
  languages: string[]
  requireReview: boolean
}

export interface ProgramDraft {
  artifactId?: string
  name: string
  description: string
  version: string
  entityForms: EntityForm[]
  externalSync: ExternalSync
  authConfigs: AuthConfig[]
  selfService: SelfServiceConfig
  /** Programs offered for enrolment via OpenSPP `assign_program` CR workflow. */
  programs: AppProgram[]
  /** Claim-169 identity verification config (trust anchors + enable flag). */
  claim169: Claim169Config
  /** Inji wallet per-field VC verification config (trust anchors + templates). */
  inji: InjiConfig
  /** Cached OpenSPP V2 fields for mapping UI */
  opensppV2Fields?: OpenSppV2Field[]
}

export interface StepValidation {
  general: boolean
  integration: boolean
  forms: boolean
  mapping: boolean
  auth: boolean
}

export interface StepErrors {
  general: {
    name?: string
    description?: string
    version?: string
  }
  integration: {
    type?: string
    url?: string
  }
  forms: {
    global?: string
    items: Record<string, { name?: string; title?: string; formio?: string }>
    circularDep?: boolean
  }
  mapping: {
    global?: string
  }
  auth: Record<string, { type?: string; fieldsError?: string; fields?: Record<string, string> }>
}

const STORAGE_KEY = 'program-draft'
const DRAFT_META_KEY = 'program-draft-meta'

/** The stored program an edit draft is based on. Changes and version bumps are measured against it. */
interface ProgramBase {
  /** Identifies the stored program, to notice when somebody else saves it. */
  fingerprint: string
  version: string
  /** Keyed by form name, so a form that is re-imported or re-added keeps its version line. */
  forms: Record<string, { version?: string; formHash: string }>
}

/** The stored program is not the one the draft is based on, so saving would replace unseen changes. */
interface StoredProgramConflict {
  stored: ProgramBase
  /** The parts that differ from the draft. */
  differences: string[]
  /** False for a draft from before the base was saved with it: the changes may all be the draft's own. */
  changedSinceDraft: boolean
}

interface DraftMeta {
  id: string | null
  mode: 'create' | 'edit' | 'copy'
  lastSaved: string
  /** Missing in drafts saved by releases before form versioning. */
  base?: ProgramBase | null
  versionBumpLevel?: VersionBumpLevel
}

const getEmptyDraft = (): ProgramDraft => ({
  artifactId: undefined,
  name: '',
  description: '',
  version: '1',
  entityForms: [],
  externalSync: {
    type: undefined,
    url: '',
    extraFields: [],
    adapterConfig: {},
  },
  authConfigs: [],
  selfService: {
    enabled: false,
    authMethods: [],
    allowedForms: [],
    languages: [],
    requireReview: false,
  },
  programs: [],
  claim169: { enabled: false, trustedIssuers: [] },
  inji: { enabled: false, trustedIssuers: [], credentialTemplates: [] },
  opensppV2Fields: [],
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const draftFromConfig = (config: any): ProgramDraft => ({
  artifactId: config.artifactId,
  name: config.name || '',
  description: config.description || '',
  version: config.version || '1',
  entityForms: (config.entityForms || []).map((f: Record<string, unknown>) => ({
    ...f,
    dependsOn: f.dependsOn ?? '',
    entityType: f.entityType ?? '',
    nameField: (f.nameField as string) ?? '',
  })),
  externalSync: {
    type: config.externalSync?.type,
    url: config.externalSync?.url || '',
    extraFields: config.externalSync?.extraFields || [],
    adapterConfig: config.externalSync?.adapterConfig || {},
    fieldMappings: config.externalSync?.fieldMappings || [],
  },
  authConfigs: config.authConfigs || [],
  selfService: config.selfService
    ? { languages: [], ...config.selfService }
    : {
        enabled: false,
        authMethods: [],
        allowedForms: [],
        languages: [],
        requireReview: false,
      },
  programs: config.programs ?? [],
  claim169: config.claim169 ?? { enabled: false, trustedIssuers: [] },
  inji: config.inji ?? { enabled: false, trustedIssuers: [], credentialTemplates: [] },
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const baseFromConfig = (config: any): ProgramBase => ({
  fingerprint: sha256Hex(canonicalizeJson(config)),
  version: config.version || '',
  // Hash the loaded definitions rather than trusting a stored hash, so an untouched form never
  // counts as changed.
  forms: Object.fromEntries(
    draftFromConfig(config).entityForms.map((form) => [
      form.name,
      { version: form.version, formHash: computeFormHash(form) },
    ]),
  ),
})

/** Names the parts that saving `draft` would change in the stored program. */
const differencesBetween = (stored: ProgramDraft, draft: ProgramDraft): string[] => {
  const differs = (a: unknown, b: unknown) => canonicalizeJson(a) !== canonicalizeJson(b)
  const { fieldMappings: storedMappings, ...storedSync } = stored.externalSync
  const { fieldMappings: draftMappings, ...draftSync } = draft.externalSync
  const general = (program: ProgramDraft) => [program.name, program.description, program.version]
  // Versions and hashes are left out: the server adds them to forms that nobody edited.
  const forms = (program: ProgramDraft) =>
    new Map(program.entityForms.map((form) => [form.name, `${form.title}\n${computeFormHash(form)}`]))
  const storedForms = forms(stored)
  const draftForms = forms(draft)

  return [
    ...(differs(general(stored), general(draft)) ? ['General information'] : []),
    ...[...new Set([...storedForms.keys(), ...draftForms.keys()])]
      .filter((name) => storedForms.get(name) !== draftForms.get(name))
      .map((name) => `Form "${name}"`),
    ...(differs(storedSync, draftSync) ? ['Integration'] : []),
    ...(differs(storedMappings ?? [], draftMappings ?? []) ? ['Field mapping'] : []),
    ...(differs(stored.programs, draft.programs) ? ['Programs'] : []),
    ...(differs(stored.claim169, draft.claim169) ? ['Claim-169'] : []),
    ...(differs(stored.inji, draft.inji) ? ['Inji Verify'] : []),
    ...(differs(stored.authConfigs, draft.authConfigs) ? ['Authentication'] : []),
    ...(differs(stored.selfService, draft.selfService) ? ['Self-service'] : []),
  ]
}

const getEmptyErrors = (): StepErrors => ({
  general: {},
  integration: {},
  forms: { items: {} },
  mapping: {},
  auth: {},
})

export const useProgramDraftStore = defineStore('programDraft', () => {
  // State
  const draft = ref<ProgramDraft>(getEmptyDraft())
  const errors = ref<StepErrors>(getEmptyErrors())
  const isLoading = ref(false)
  const isSaving = ref(false)
  const isDirty = ref(false)
  const lastSavedAt = ref<Date | null>(null)
  const mode = ref<'create' | 'edit' | 'copy'>('create')
  const editingId = ref<string | null>(null)
  const pendingRecovery = ref(false)
  /** Null for a new program, and for an edit draft until the stored program is known. */
  const base = ref<ProgramBase | null>(null)
  const conflict = ref<StoredProgramConflict | null>(null)
  /** Whether the stored program could be compared with an edit draft. Saving needs `'checked'`. */
  const storedProgramStatus = ref<'checked' | 'checking' | 'failed'>('checked')
  const versionBumpLevel = ref<VersionBumpLevel>('patch')
  /** What the server had to say about the last program it saved. */
  const saveWarnings = ref<string[]>([])

  const currentBase = computed(() => conflict.value?.stored ?? base.value)

  /** Edited forms with the version they will be saved under. `submit` sends exactly these. */
  const changedFormVersions = computed(() => {
    if (mode.value !== 'edit') return []
    return draft.value.entityForms.flatMap((form) => {
      const baseline = currentBase.value?.forms[form.name]
      const formHash = computeFormHash(form)
      if (!baseline || formHash === baseline.formHash) return []
      // Forms saved before versioning count as 1.0.0.
      const oldVersion = baseline.version || '1.0.0'
      return {
        name: form.name,
        title: form.title || form.name,
        oldVersion,
        newVersion: bumpFormVersion(oldVersion, formHash, versionBumpLevel.value),
        formHash,
      }
    })
  })

  const storedProgramVersion = computed(() => currentBase.value?.version)

  /** The program version `submit` sends, or null when the user has to enter a higher one first. */
  const nextProgramVersion = computed(() =>
    changedFormVersions.value.length > 0
      ? programVersionAfter(draft.value.version, storedProgramVersion.value, versionBumpLevel.value)
      : draft.value.version,
  )

  // Computed
  const stepValidation = computed<StepValidation>(() => ({
    general: !errors.value.general.name && !errors.value.general.description && !errors.value.general.version,
    integration: !errors.value.integration.type && !errors.value.integration.url,
    forms: !errors.value.forms.global && Object.keys(errors.value.forms.items).length === 0 && !errors.value.forms.circularDep,
    mapping: !errors.value.mapping.global,
    auth: Object.keys(errors.value.auth).length === 0,
  }))

  const isValid = computed(() => {
    return (
      stepValidation.value.general &&
      stepValidation.value.integration &&
      stepValidation.value.forms &&
      stepValidation.value.mapping &&
      stepValidation.value.auth
    )
  })

  const hasRecoverableDraft = computed(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY)
      return !!stored
    } catch {
      return false
    }
  })

  // Watchers for auto-save
  watch(
    [draft, versionBumpLevel],
    () => {
      isDirty.value = true
      if (pendingRecovery.value) return
      saveDraftToStorage()
    },
    { deep: true }
  )

  // Actions
  const saveDraftToStorage = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(draft.value))
      const meta: DraftMeta = {
        id: editingId.value,
        mode: mode.value,
        lastSaved: new Date().toISOString(),
        base: base.value,
        versionBumpLevel: versionBumpLevel.value,
      }
      localStorage.setItem(DRAFT_META_KEY, JSON.stringify(meta))
      lastSavedAt.value = new Date()
    } catch (e) {
      console.error('Failed to save draft to localStorage:', e)
    }
  }

  const loadDraftFromStorage = (): boolean => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY)
      const metaStored = localStorage.getItem(DRAFT_META_KEY)
      if (stored && metaStored) {
        draft.value = JSON.parse(stored)
        const meta: DraftMeta = JSON.parse(metaStored)
        editingId.value = meta.id
        mode.value = meta.mode
        lastSavedAt.value = new Date(meta.lastSaved)
        base.value = meta.base ?? null
        conflict.value = null
        versionBumpLevel.value = meta.versionBumpLevel ?? 'patch'
        isDirty.value = false
        pendingRecovery.value = false
        void checkStoredProgram()
        return true
      }
      return false
    } catch (e) {
      console.error('Failed to load draft from localStorage:', e)
      return false
    }
  }

  /**
   * Compares the stored program with the one an edit draft is based on. Never changes the draft.
   *
   * @returns Whether the draft can be saved without replacing changes the user has not seen.
   */
  const checkStoredProgram = async (): Promise<boolean> => {
    const id = editingId.value
    if (mode.value !== 'edit' || !id) {
      storedProgramStatus.value = 'checked'
      return true
    }
    storedProgramStatus.value = 'checking'
    try {
      const config = await getApp(id)
      if (editingId.value !== id) return false
      const stored = baseFromConfig(config)
      const differences =
        stored.fingerprint === base.value?.fingerprint ? [] : differencesBetween(draftFromConfig(config), draft.value)
      if (differences.length > 0) {
        conflict.value = { stored, differences, changedSinceDraft: base.value !== null }
      } else {
        conflict.value = null
        base.value = stored
      }
      storedProgramStatus.value = 'checked'
      return conflict.value === null
    } catch (e) {
      console.error('Failed to load the stored program:', e)
      if (editingId.value === id) storedProgramStatus.value = 'failed'
      return false
    }
  }

  /** The user has seen what differs and wants the draft to replace the stored program. */
  const acceptConflict = () => {
    if (!conflict.value) return
    base.value = conflict.value.stored
    conflict.value = null
    // Devices only accept a version that is not older than the one they may already have.
    if (isNewerProgramVersion(base.value.version, draft.value.version)) {
      draft.value.version = base.value.version
    }
    saveDraftToStorage()
  }

  const startFrom = (newBase: ProgramBase | null) => {
    base.value = newBase
    conflict.value = null
    storedProgramStatus.value = 'checked'
    versionBumpLevel.value = 'patch'
    isDirty.value = false
  }

  const clearPendingRecovery = () => {
    pendingRecovery.value = false
  }

  const clearDraftFromStorage = () => {
    try {
      localStorage.removeItem(STORAGE_KEY)
      localStorage.removeItem(DRAFT_META_KEY)
    } catch (e) {
      console.error('Failed to clear draft from localStorage:', e)
    }
  }

  const initNewDraft = (clearStorage = true) => {
    draft.value = getEmptyDraft()
    errors.value = getEmptyErrors()
    mode.value = 'create'
    editingId.value = null
    startFrom(null)
    if (clearStorage) {
      lastSavedAt.value = null
      clearDraftFromStorage()
    } else {
      try {
        const metaStored = localStorage.getItem(DRAFT_META_KEY)
        if (metaStored) {
          const meta: DraftMeta = JSON.parse(metaStored)
          lastSavedAt.value = new Date(meta.lastSaved)
        } else {
          lastSavedAt.value = null
        }
      } catch {
        lastSavedAt.value = null
      }
    }
  }

  const initEditDraft = async (id: string) => {
    isLoading.value = true
    try {
      const config = await getApp(id)
      draft.value = draftFromConfig(config)
      errors.value = getEmptyErrors()
      mode.value = 'edit'
      editingId.value = id
      startFrom(baseFromConfig(config))
      saveDraftToStorage()
    } finally {
      isLoading.value = false
    }
  }

  const initCopyDraft = async (id: string) => {
    isLoading.value = true
    try {
      const config = await getApp(id)
      const copied = draftFromConfig(config)
      draft.value = {
        ...copied,
        artifactId: undefined,
        name: (config.name || '') + ' Copy',
        // A copy is a new program, so its forms follow the current rule from the start.
        entityForms: copied.entityForms.map((form) => ({
          ...form,
          formio: form.formio ? ensureSubmitButton(form.formio as object) : form.formio,
        })),
      }
      errors.value = getEmptyErrors()
      mode.value = 'copy'
      editingId.value = null
      startFrom(null)
      saveDraftToStorage()
    } finally {
      isLoading.value = false
    }
  }

  // Validation
  const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _-]*$/

  const validateGeneral = (): boolean => {
    errors.value.general = {}
    let valid = true

    if (!draft.value.name.trim()) {
      errors.value.general.name = 'Name is required'
      valid = false
    } else if (!NAME_PATTERN.test(draft.value.name.trim())) {
      errors.value.general.name = 'Name must start with a letter or number and contain only letters, numbers, spaces, hyphens, and underscores'
      valid = false
    }
    if (!draft.value.description.trim()) {
      errors.value.general.description = 'Description is required'
      valid = false
    }
    if (!draft.value.version.trim()) {
      errors.value.general.version = 'Version is required'
      valid = false
    }

    return valid
  }

  const validateForms = (): boolean => {
    errors.value.forms = { items: {} }
    let valid = true

    if (draft.value.entityForms.length === 0) {
      errors.value.forms.global = 'At least one entity form is required'
      valid = false
    }

    draft.value.entityForms.forEach((form) => {
      const formErrors: { name?: string; title?: string; formio?: string; entityType?: string } = {}
      if (!form.name.trim()) {
        formErrors.name = 'Name is required'
        valid = false
      }
      if (!form.title.trim()) {
        formErrors.title = 'Title is required'
        valid = false
      }
      if (!form.entityType) {
        formErrors.entityType = 'Entity type is required'
        valid = false
      }
      if (!form.formio) {
        formErrors.formio = 'Form definition is required'
        valid = false
      }
      if (Object.keys(formErrors).length > 0) {
        errors.value.forms.items[form.name || `form-${draft.value.entityForms.indexOf(form)}`] = formErrors
      }
    })

    // Check for circular dependencies
    const hasCircular = checkCircularDependencies()
    if (hasCircular) {
      errors.value.forms.circularDep = true
      valid = false
    }

    return valid
  }

  const checkCircularDependencies = (): boolean => {
    const dependencyMap = new Map<string, string>()
    draft.value.entityForms.forEach((form) => {
      if (form.name && form.dependsOn) {
        dependencyMap.set(form.name, form.dependsOn)
      }
    })

    const visited = new Set<string>()
    const recursionStack = new Set<string>()

    const hasCycle = (node: string): boolean => {
      if (!dependencyMap.has(node)) return false
      if (recursionStack.has(node)) return true
      if (visited.has(node)) return false

      visited.add(node)
      recursionStack.add(node)

      const dependency = dependencyMap.get(node)
      if (dependency && hasCycle(dependency)) {
        return true
      }

      recursionStack.delete(node)
      return false
    }

    for (const [node] of dependencyMap) {
      if (hasCycle(node)) {
        return true
      }
    }

    return false
  }

  const validateIntegration = (): boolean => {
    errors.value.integration = {}
    let valid = true

    if (!draft.value.externalSync.type) {
      errors.value.integration.type = 'Integration type is required'
      valid = false
    }
    if (!draft.value.externalSync.url.trim()) {
      errors.value.integration.url = 'API URL is required'
      valid = false
    }

    return valid
  }

  const validateMapping = (): boolean => {
    errors.value.mapping = {}
    // Mapping is optional, so always return true
    // Could add validation for required mappings in the future
    return true
  }

  // Legacy alias for backward compatibility
  const validateSync = (): boolean => {
    return validateIntegration()
  }

  const validateAuth = (): boolean => {
    errors.value.auth = {}
    let valid = true

    draft.value.authConfigs.forEach((authConfig, index) => {
      const configErrors: { type?: string; fieldsError?: string; fields?: Record<string, string> } = {}

      if (authConfig.type === '') {
        configErrors.type = 'Type is required'
        valid = false
      }
      if (Object.keys(authConfig.fields).length === 0) {
        configErrors.fieldsError = 'At least one field is required'
        valid = false
      } else {
        const fieldErrors: Record<string, string> = {}
        Object.entries(authConfig.fields).forEach(([key, value]) => {
          if (!key.trim()) {
            fieldErrors[key] = 'Field name is required'
            valid = false
          }
          if (!value.trim()) {
            fieldErrors[key] = 'Field value is required'
            valid = false
          }
        })
        if (Object.keys(fieldErrors).length > 0) {
          configErrors.fields = fieldErrors
        }
      }

      if (Object.keys(configErrors).length > 0) {
        errors.value.auth[index] = configErrors
      }
    })

    return valid
  }

  const validateAll = (): boolean => {
    const generalValid = validateGeneral()
    const integrationValid = validateIntegration()
    const formsValid = validateForms()
    const mappingValid = validateMapping()
    const authValid = validateAuth()
    return generalValid && integrationValid && formsValid && mappingValid && authValid
  }

  // OpenSPP V2 Fields Management
  const setOpenSppV2Fields = (fields: OpenSppV2Field[]) => {
    draft.value.opensppV2Fields = fields
  }

  // Entity Form Actions
  const addEntityForm = () => {
    draft.value.entityForms.push({
      name: '',
      title: '',
      dependsOn: '',
      entityType: '',
      nameField: '',
      formio: null,
    })
  }

  const removeEntityForm = (index: number) => {
    draft.value.entityForms.splice(index, 1)
  }

  const updateEntityForm = (index: number, updates: Partial<EntityForm>) => {
    if (draft.value.entityForms[index]) {
      Object.assign(draft.value.entityForms[index], updates)
    }
  }

  const getDependsOnOptions = (currentForm: EntityForm) => {
    return draft.value.entityForms
      .filter(
        (form) =>
          form.name !== currentForm.name &&
          form.name !== '' &&
          form.title !== '' &&
          form.dependsOn !== currentForm.name
      )
      .map((form) => ({ name: form.name, title: form.title }))
  }

  // Auth Config Actions
  const addAuthConfig = () => {
    draft.value.authConfigs.push({
      type: '',
      fields: {},
    })
  }

  const removeAuthConfig = (index: number) => {
    draft.value.authConfigs.splice(index, 1)
  }

  // Returns the generated config ID for the current draft
  const getGeneratedId = (): string => {
    if (mode.value === 'edit' && editingId.value) return editingId.value
    return draft.value.name.toLowerCase().replace(/ /g, '-')
  }

  // Check if a program with the same generated ID already exists
  const checkDuplicate = async (): Promise<string | null> => {
    if (mode.value === 'edit') return null
    const generatedId = getGeneratedId()
    if (!generatedId) return null
    try {
      const result = await getAppsApi({ search: generatedId, pageSize: 10 })
      if (result.data.some((app) => app.id === generatedId)) {
        return generatedId
      }
    } catch {
      // If check fails, proceed without blocking
    }
    return null
  }

  // Submit
  const submit = async (): Promise<boolean> => {
    if (!validateAll()) {
      return false
    }

    isSaving.value = true
    try {
      if (!(await checkStoredProgram())) return false
      const version = nextProgramVersion.value
      if (version === null) return false

      const changedForms = new Map(changedFormVersions.value.map((change) => [change.name, change]))
      const serializedForms = draft.value.entityForms.map((form) => {
        const { nameField, dependsOn, ...rest } = form
        const withId: Record<string, unknown> = { id: form.name, ...rest }
        if (dependsOn) {
          withId.dependsOn = dependsOn
        }
        const change = changedForms.get(form.name)
        if (change) {
          withId.version = change.newVersion
          withId.formHash = change.formHash
        } else if (base.value?.forms[form.name]) {
          // Unchanged, so it is the stored version, even if the draft was started from an older one.
          withId.version = base.value.forms[form.name].version
        }
        return nameField ? { ...withId, nameField } : withId
      })

      const config = {
        artifactId: draft.value.artifactId || undefined,
        id: getGeneratedId(),
        name: draft.value.name,
        description: draft.value.description,
        version,
        entityForms: serializedForms,
        externalSync: draft.value.externalSync,
        authConfigs: draft.value.authConfigs,
        selfService: { ...draft.value.selfService },
        programs: draft.value.programs,
        claim169: draft.value.claim169.enabled || draft.value.claim169.trustedIssuers.length > 0
          ? draft.value.claim169
          : null,
        inji:
          draft.value.inji.enabled ||
          draft.value.inji.trustedIssuers.length > 0 ||
          draft.value.inji.credentialTemplates.length > 0
            ? draft.value.inji
            : null,
      }

      const formData = new FormData()
      formData.append(
        'config',
        new Blob([JSON.stringify(config)], { type: 'application/json' }),
        'config.json'
      )

      const saved =
        mode.value === 'edit' && editingId.value
          ? await updateAppApi(editingId.value, formData)
          : await createAppApi(formData)
      saveWarnings.value = saved?.warnings ?? []

      clearDraftFromStorage()
      isDirty.value = false
      return true
    } finally {
      isSaving.value = false
    }
  }

  // Import from OpenSPP YAML
  const importFromOpenSppSpec = (importResult: {
    name?: string
    description?: string
    artifactId?: string
    entityForms: Array<{
      name: string
      title: string
      dependsOn?: string
      formio: unknown
    }>
  }) => {
    if (importResult.name) {
      draft.value.name = importResult.name
    }
    if (importResult.description) {
      draft.value.description = importResult.description
    }
    if (importResult.artifactId) {
      draft.value.artifactId = importResult.artifactId
    }
    draft.value.entityForms = importResult.entityForms.map((form) => ({
      name: form.name,
      title: form.title,
      dependsOn: form.dependsOn ?? '',
      entityType: '',
      nameField: '',
      formio: form.formio,
    }))
    errors.value.forms = { items: {} }
  }

  return {
    // State
    draft,
    errors,
    isLoading,
    isSaving,
    isDirty,
    lastSavedAt,
    mode,
    editingId,
    pendingRecovery,
    versionBumpLevel,
    conflict,
    storedProgramStatus,
    saveWarnings,

    // Computed
    stepValidation,
    isValid,
    hasRecoverableDraft,
    changedFormVersions,
    storedProgramVersion,
    nextProgramVersion,

    // Actions
    checkStoredProgram,
    acceptConflict,
    initNewDraft,
    initEditDraft,
    initCopyDraft,
    loadDraftFromStorage,
    clearDraftFromStorage,
    clearPendingRecovery,
    saveDraftToStorage,

    // Validation
    validateGeneral,
    validateIntegration,
    validateForms,
    validateMapping,
    validateSync,
    validateAuth,
    validateAll,

    // OpenSPP V2 Fields
    setOpenSppV2Fields,

    // Entity Form Actions
    addEntityForm,
    removeEntityForm,
    updateEntityForm,
    getDependsOnOptions,
    checkCircularDependencies,

    // Auth Config Actions
    addAuthConfig,
    removeAuthConfig,

    // Submit
    checkDuplicate,
    submit,

    // Import
    importFromOpenSppSpec,
  }
})
