<!--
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
-->

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { getApp, updateApp, type InjiConfig } from '@/api'
import { useSnackBarStore } from '@/stores/snackBar'
import FormioBuilder from '@/components/FormioBuilder.vue'
import { nextProgramVersion as programVersionAfter } from '@/utils/programVersion'
import { ensureSubmitButton } from '@/formio/submitButton'
import {
  bumpFormVersion,
  computeFormHash,
  isNewerProgramVersion,
  type VersionBumpLevel,
} from '@idpass/data-collect-core'

// Standalone single-form editor (#17). Opens the Form.io designer for ONE
// form reached directly from the program detail page — no wizard, no draft
// store. On save it re-loads the full config, splices in just this form's
// edited schema, and PUTs the whole config back (the backend only accepts a
// full config.json). The wizard flow is untouched.

interface EntityForm {
  id?: string
  name: string
  title: string
  dependsOn?: string
  entityType?: 'group' | 'individual' | 'record'
  nameField?: string
  formio?: Record<string, unknown>
  version?: string
  [key: string]: unknown
}

interface AppConfig {
  id: string
  name: string
  version?: string
  entityForms?: EntityForm[]
  inji?: InjiConfig | null
  [key: string]: unknown
}

const route = useRoute()
const router = useRouter()
const snackBarStore = useSnackBarStore()

const configId = computed(() => route.params.id as string)
const formIndex = computed(() => Number.parseInt(route.params.formIndex as string, 10))

const config = ref<AppConfig | null>(null)
const schema = ref<object>({})
const baselineHash = ref<string>('')
const bumpLevel = ref<VersionBumpLevel>('patch')
/** Only asked for when the program version can't be bumped. */
const enteredProgramVersion = ref('')
const isLoading = ref(true)
const isSaving = ref(false)
/** The latest design is still loading, so `schema` may be out of date. */
const isBuilderBusy = ref(false)
const error = ref<string | null>(null)

const currentForm = computed<EntityForm | null>(() => {
  if (!config.value?.entityForms) return null
  return config.value.entityForms[formIndex.value] ?? null
})

const hashOf = (formio: object) => {
  if (!currentForm.value) return ''
  return computeFormHash({
    formio,
    entityType: currentForm.value.entityType,
    dependsOn: currentForm.value.dependsOn,
    nameField: currentForm.value.nameField,
  })
}

const publishedSchema = computed(() =>
  hashOf(schema.value) === baselineHash.value ? schema.value : ensureSubmitButton(schema.value),
)

const currentHash = computed(() => hashOf(publishedSchema.value))

const hasSchemaChanged = computed(() => {
  return Boolean(baselineHash.value && currentHash.value && currentHash.value !== baselineHash.value)
})

/** Forms saved before versioning count as 1.0.0. */
const currentFormVersion = computed(() => currentForm.value?.version || '1.0.0')

const nextFormVersion = computed(() => {
  if (!currentForm.value) return ''
  if (!hasSchemaChanged.value) {
    return currentForm.value.version || ''
  }
  return bumpFormVersion(currentFormVersion.value, currentHash.value, bumpLevel.value)
})

const bumpedProgramVersion = computed(() =>
  hasSchemaChanged.value
    ? programVersionAfter(config.value?.version ?? '', config.value?.version, bumpLevel.value)
    : config.value?.version,
)

/** The program version that saving sends, or null while the user still has to enter a higher one. */
const nextProgramVersion = computed(() => {
  if (bumpedProgramVersion.value !== null) return bumpedProgramVersion.value
  const entered = enteredProgramVersion.value.trim()
  return isNewerProgramVersion(entered, config.value?.version) ? entered : null
})

const formTitle = computed(() => currentForm.value?.title || currentForm.value?.name || 'Form')

const goBack = () => {
  router.push({ name: 'app-details', params: { id: configId.value } })
}

onMounted(async () => {
  isLoading.value = true
  error.value = null
  try {
    const loaded = (await getApp(configId.value)) as AppConfig
    config.value = loaded
    const forms = loaded.entityForms ?? []
    if (Number.isNaN(formIndex.value) || formIndex.value < 0 || formIndex.value >= forms.length) {
      error.value = 'The requested form could not be found.'
      return
    }
    const loadedForm = forms[formIndex.value]
    const formio = loadedForm?.formio
    schema.value = formio ? JSON.parse(JSON.stringify(formio)) : {}
    baselineHash.value = computeFormHash(loadedForm)
  } catch {
    error.value = 'Failed to load the collection program configuration.'
  } finally {
    isLoading.value = false
  }
})

const save = async () => {
  const version = nextProgramVersion.value
  if (!config.value?.entityForms || version === null || isBuilderBusy.value) return
  isSaving.value = true
  try {
    // Splice the edited schema into just this form, mirroring the wizard's
    // serialization: re-add `id: form.name` and strip the store-only
    // `nameField` when empty so the payload matches AppConfigSchema.
    const schemaChanged = hasSchemaChanged.value
    const entityForms = config.value.entityForms.map((form, index) => {
      const { nameField, ...rest } = form
      const isEdited = index === formIndex.value
      const formio = isEdited ? publishedSchema.value : form.formio
      const withId: Record<string, unknown> = { ...rest, id: form.name, formio }
      if (isEdited && schemaChanged) {
        withId.version = nextFormVersion.value
        withId.formHash = currentHash.value
      }
      return nameField ? { ...withId, nameField } : withId
    })

    const nextConfig = {
      ...config.value,
      version,
      entityForms,
    }

    const formData = new FormData()
    formData.append(
      'config',
      new Blob([JSON.stringify(nextConfig)], { type: 'application/json' }),
      'config.json',
    )

    await updateApp(configId.value, formData)
    snackBarStore.showSnackbar('Form saved', 'success')
    goBack()
  } catch {
    snackBarStore.showSnackbar('Failed to save the form', 'error')
  } finally {
    isSaving.value = false
  }
}
</script>

<template>
  <div class="form-edit-view">
    <div class="form-edit-view__topbar">
      <div class="form-edit-view__title">
        <v-btn icon="mdi-arrow-left" variant="text" size="small" aria-label="Back" @click="goBack" />
        <h2 class="text-h6">Edit form: {{ formTitle }}</h2>
      </div>
      <div class="form-edit-view__actions">
        <template v-if="hasSchemaChanged">
          <v-chip color="info" size="small" variant="tonal" data-testid="version-bump-preview">
            {{ currentFormVersion }} &rarr; {{ nextFormVersion }}
          </v-chip>
          <v-select
            v-model="bumpLevel"
            :items="['patch', 'minor', 'major']"
            density="compact"
            variant="outlined"
            hide-details
            style="max-width: 110px"
            aria-label="Version bump level"
          />
        </template>
        <v-text-field
          v-if="bumpedProgramVersion === null"
          v-model="enteredProgramVersion"
          :label="`New program version (now ${config?.version})`"
          density="compact"
          variant="outlined"
          hide-details="auto"
          style="min-width: 260px"
          data-testid="program-version"
          :error-messages="nextProgramVersion === null ? 'Enter a higher version, or devices will not accept the update' : undefined"
        />
        <v-btn variant="text" :disabled="isSaving" @click="goBack">Cancel</v-btn>
        <v-btn
          color="primary"
          variant="tonal"
          :loading="isSaving"
          :disabled="isLoading || !!error || isBuilderBusy || nextProgramVersion === null"
          @click="save"
        >
          Save
        </v-btn>
      </div>
    </div>

    <div v-if="isLoading" class="form-edit-view__state">
      <v-progress-circular indeterminate color="primary" />
    </div>

    <v-alert v-else-if="error" type="error" variant="tonal" class="ma-4">
      {{ error }}
    </v-alert>

    <div v-else class="form-edit-view__builder">
      <FormioBuilder
        v-model="schema"
        v-model:busy="isBuilderBusy"
        :credential-templates="config?.inji?.credentialTemplates ?? []"
        class="form-edit-view__builder-host"
      />
    </div>
  </div>
</template>

<style scoped>
.form-edit-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 100vh;
}

.form-edit-view__topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.75rem 1rem;
  border-bottom: 1px solid rgba(0, 0, 0, 0.12);
}

.form-edit-view__title {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
}

.form-edit-view__title h2 {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.form-edit-view__actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.form-edit-view__state {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  padding: 3rem;
}

.form-edit-view__builder {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.form-edit-view__builder-host {
  flex: 1;
  width: 100%;
  height: 100%;
}
</style>
