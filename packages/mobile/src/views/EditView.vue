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
import { useDatabase } from '@/database'
import { TenantAppData } from '@/schemas/tenantApp.schema'
import { store } from '@/store'
import { EntityForm } from '@/utils/formIoUtils'
import { reverseTransformEntityData } from '@/utils/reverseTransformData'
import FormioWrapper from '@/components/FormioWrapper.vue'
import { SyncLevel, resolveEntityForm, type EntityDoc } from '@idpass/data-collect-core'
import { v4 as uuidv4 } from 'uuid'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useInjiVerification } from '@/composables/useInjiVerification'
import { usePageTitle } from '@/composables/usePageTitle'
import { useUnsavedChanges } from '@/composables/useUnsavedChanges'
import { useSyncService } from '@/store/syncService'

const route = useRoute()
const router = useRouter()
const { setPageTitle } = usePageTitle()
const syncService = useSyncService()
const database = useDatabase()
const tenantapp = ref<TenantAppData>()
const entityForm = ref<EntityForm>()
const latestForm = ref<EntityForm>()
const storedEntityData = ref<unknown>()
const entityType = ref<EntityDoc['type']>()
const formio = ref<unknown>()
const isSubmitting = ref(false)
const { formListeners } = useUnsavedChanges(isSubmitting)
const inji = useInjiVerification()

const hasNewerFormVersion = computed(() => {
  return Boolean(
    latestForm.value?.version &&
    entityForm.value?.version &&
    latestForm.value.version !== entityForm.value.version
  )
})

const upgradeToLatestForm = () => {
  if (!latestForm.value) return
  entityForm.value = latestForm.value
  formio.value = latestForm.value.formio
  setPageTitle(latestForm.value.title ? `Edit ${latestForm.value.title}` : null)
}

onUnmounted(() => {
  inji.reset()
})

const onCancel = () => {
  if (window.history.state?.back) {
    router.back()
  } else {
    navigateToDetail()
  }
}

const navigateToDetail = () => {
  const appId = route.params.id as string
  const entity = route.params.entity as string
  const guid = route.params.guid as string
  const rest = route.params.rest as string | undefined
  const basePath = rest ? `/app/${appId}/${rest}${entity}` : `/app/${appId}/${entity}`
  router.replace(`${basePath}/${guid}/detail`)
}

onMounted(async () => {
  try {
    const foundDocuments = await database.tenantapps
      .find({
        selector: {
          id: route.params.id
        }
      })
      .exec()
    tenantapp.value = foundDocuments[0]
    latestForm.value = tenantapp.value.entityForms.find(
      (entity) => entity.name === route.params.entity
    )

    const entityData = await store.searchEntities([{ guid: route.params.guid }])
    if (!entityData || entityData.length === 0) {
      console.error('Entity not found for edit view')
      navigateToDetail()
      return
    }

    entityType.value = entityData[0].modified.type
    entityForm.value = resolveEntityForm(
      tenantapp.value.entityForms,
      tenantapp.value.entityFormHistory,
      route.params.entity as string,
      entityData[0].modified.formVersion
    )

    if (!entityForm.value) {
      console.error('Entity form not found for edit view')
      navigateToDetail()
      return
    }

    setPageTitle(entityForm.value.title ? `Edit ${entityForm.value.title}` : null)
    formio.value = entityForm.value.formio

    const rawData = entityData[0].modified.data

    // Rebuild the Inji verification session from persisted provenance so
    // verified badges show on the form fields when editing an existing entity.
    if (typeof rawData === 'object' && rawData !== null) {
      inji.hydrate(rawData as Record<string, unknown>)
    }

    const fieldMappings = tenantapp.value.externalSync?.fieldMappings
    if (fieldMappings && fieldMappings.length > 0 && typeof rawData === 'object' && rawData !== null) {
      try {
        storedEntityData.value = reverseTransformEntityData(
          rawData as Record<string, unknown>,
          fieldMappings
        )
      } catch (error) {
        console.error('Error applying reverse transformers:', error)
        storedEntityData.value = rawData
      }
    } else {
      storedEntityData.value = rawData
    }
  } catch (error) {
    console.error('Error loading entity for editing:', error)
    navigateToDetail()
  }
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const onSubmit = async (submission: any) => {
  if (isSubmitting.value) return
  isSubmitting.value = true
  try {
    const entityGuid = route.params.guid

    await store.submitForm({
      guid: uuidv4(),
      entityGuid: entityGuid as string,
      type: `update-${entityType.value}`,
      data: {
        ...submission.data,
        ...(inji.serializeForSave() ?? {}),
        entityName: entityForm.value.name,
        _displayName: entityForm.value.nameField
          ? (submission.data[entityForm.value.nameField] as string | undefined) || entityGuid
          : (submission.data.name as string | undefined) || entityGuid,
      },
      timestamp: new Date().toISOString(),
      userId: 'admin',
      syncLevel: SyncLevel.LOCAL,
      ...(entityForm.value.version ? { formVersion: entityForm.value.version } : {}),
    })
    void syncService.refreshCounts()
    navigateToDetail()
  } catch (error) {
    isSubmitting.value = false
    throw error
  }
}

const onFormError = (error: unknown) => {
  console.error('Form.io renderer error:', error)
}
</script>

<template>
  <v-container v-if="storedEntityData" fluid class="pa-2 pa-sm-4">
    <v-card elevation="0" class="form-shell">
      <v-card-text class="px-3 pt-3 pb-2 px-sm-5 pt-sm-4">
        <div class="d-flex flex-wrap align-center justify-space-between ga-2">
          <div class="form-title-block">
            <h2 class="form-title">Edit: {{ entityForm?.title }}</h2>
            <p class="form-subtitle">Update the information below.</p>
          </div>
          <v-chip
            v-if="entityForm?.displayTemplate"
            size="x-small"
            variant="flat"
            class="form-type-chip chip-truncate"
          >
            <span class="text-truncate">{{ entityForm?.displayTemplate }}</span>
          </v-chip>
        </div>
      </v-card-text>
      <v-divider class="mx-3 mx-sm-5" />
      <v-alert
        v-if="hasNewerFormVersion"
        type="info"
        variant="tonal"
        density="compact"
        class="mx-3 mx-sm-5 mt-4"
        data-testid="upgrade-form-banner"
      >
        <div class="d-flex align-center justify-space-between ga-2 flex-wrap">
          <span>
            Editing with form v{{ entityForm?.version }}. A newer version (v{{ latestForm?.version }}) is available.
          </span>
          <v-btn size="x-small" color="primary" variant="tonal" @click="upgradeToLatestForm">
            Upgrade to latest form
          </v-btn>
        </div>
      </v-alert>
      <v-card-text class="px-3 pt-3 pb-4 px-sm-5 pt-sm-4 pb-sm-5">
        <FormioWrapper
          :form="formio"
          :submission="{ data: storedEntityData }"
          v-bind="formListeners"
          @submit="onSubmit"
          @error="onFormError"
        />
      </v-card-text>
      <v-card-actions class="px-3 px-sm-5 pb-4 pt-0">
        <v-btn variant="text" @click="onCancel">Cancel</v-btn>
      </v-card-actions>
    </v-card>
  </v-container>
</template>

<style scoped>
.form-shell {
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow-card);
}

.form-title-block {
  min-width: 0;
  /* The basis reserves room for the title; a chip that no longer fits wraps below it. */
  flex: 1 1 12rem;
}

.form-title {
  margin: 0;
  color: var(--text-main);
  font-family: var(--font-family);
  font-size: 1.125rem;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.2;
}

.form-subtitle {
  margin: 0.25rem 0 0;
  color: var(--text-muted);
  font-size: var(--font-size-sm);
  line-height: 1.4;
}

.form-type-chip {
  background: var(--brand-100) !important;
  color: var(--brand-dark) !important;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  font-size: 0.625rem !important;
}
</style>
