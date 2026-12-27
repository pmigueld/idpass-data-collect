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

<template>
  <div class="formio-builder-shell">
    <div class="formio-builder-toolbar" role="toolbar" aria-label="Form builder controls">
      <v-btn-toggle
        v-model="mode"
        mandatory
        density="compact"
        variant="outlined"
        color="primary"
        class="formio-builder-toolbar__modes"
      >
        <v-btn value="design" size="small" data-testid="builder-mode-design">
          <v-icon start size="16">mdi-pencil-ruler</v-icon>
          Design
        </v-btn>
        <v-btn value="preview" size="small" data-testid="builder-mode-preview">
          <v-icon start size="16">mdi-eye-outline</v-icon>
          Preview
        </v-btn>
        <v-btn value="json" size="small" data-testid="builder-mode-json">
          <v-icon start size="16">mdi-code-json</v-icon>
          JSON
        </v-btn>
      </v-btn-toggle>

      <div v-if="mode === 'design'" class="formio-builder-toolbar__search">
        <v-icon size="16" class="formio-builder-toolbar__search-icon">mdi-magnify</v-icon>
        <input
          v-model="paletteSearch"
          type="search"
          class="formio-builder-toolbar__search-input"
          placeholder="Filter palette components..."
          aria-label="Filter palette components"
          data-testid="builder-palette-search"
        />
      </div>

      <v-btn-toggle
        v-else-if="mode === 'preview'"
        v-model="previewViewport"
        mandatory
        density="compact"
        variant="outlined"
        color="primary"
        class="formio-builder-toolbar__viewport"
      >
        <v-btn value="desktop" size="small" data-testid="builder-preview-desktop">
          <v-icon start size="16">mdi-monitor</v-icon>
          Desktop
        </v-btn>
        <v-btn value="mobile" size="small" data-testid="builder-preview-mobile">
          <v-icon start size="16">mdi-cellphone</v-icon>
          Mobile
        </v-btn>
      </v-btn-toggle>
    </div>

    <div class="formio-builder-body">
      <div v-show="mode === 'design'" ref="mountEl" class="formio-builder-host" />

      <div
        v-if="mode === 'preview'"
        class="formio-builder-preview"
        :class="{ 'formio-builder-preview--mobile': previewViewport === 'mobile' }"
        data-testid="builder-preview-pane"
      >
        <div class="formio-builder-preview__frame">
          <FormioRenderer :key="previewRenderKey" :schema="currentSchema" />
        </div>
      </div>

      <div v-if="mode === 'json'" class="formio-builder-json" data-testid="builder-json-pane">
        <v-alert
          v-if="jsonError"
          type="error"
          variant="tonal"
          density="compact"
          class="mb-2"
          data-testid="builder-json-error"
        >
          {{ jsonError }}
        </v-alert>
        <textarea
          :value="jsonText"
          class="formio-builder-json__editor"
          spellcheck="false"
          aria-label="Form schema JSON"
          data-testid="builder-json-editor"
          @input="onJsonInput"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Formio } from '@formio/js'
import FormioRenderer from '@/components/FormioRenderer.vue'
import { loadBuilderAssets } from '@/formio/loadBuilderAssets'
import {
  credentialTemplateSource,
  INJI_CREDENTIAL_TEMPLATES_SOURCE,
  registerBuilderComponents,
} from '@/formio/builderComponents'
import {
  applyEditFormTabs,
  registerScopedEditFormTabs,
  scopedEditFormOverrides,
  unregisterScopedEditFormTabs,
} from '@/formio/editFormTabs'
import {
  buildFormioBuilderOptions,
  createBuilderScopeId,
  registerScopedCustomValidators,
  registerScopedOptionSources,
  unregisterScopedCustomValidators,
  unregisterScopedOptionSources,
} from '@/formio/extensions'
import type { FormioBuilderExtensionConfig, FormioBuilderInstance } from '@/formio/types'
import type { InjiCredentialTemplate } from '@/api'

type BuilderMode = 'design' | 'preview' | 'json'
type PreviewViewport = 'desktop' | 'mobile'

const props = defineProps<{
  modelValue: object
  /** Tenant Inji credential templates, populating the field "Inji Verification" tab dropdown. */
  credentialTemplates?: InjiCredentialTemplate[]
  /** Optional builder extensions: palette filters, custom validators, option sources, edit tabs. */
  options?: FormioBuilderExtensionConfig
}>()

const emit = defineEmits<{
  'update:modelValue': [schema: object]
}>()

const instanceScopeId = createBuilderScopeId()
const savedPanelStates = new Map<
  HTMLElement,
  { expanded: string | null; hadShowClass: boolean; inlineDisplay: string }
>()

const mountEl = ref<HTMLDivElement | null>(null)
const mode = ref<BuilderMode>('design')
const paletteSearch = ref('')
const previewViewport = ref<PreviewViewport>('desktop')
const previewRenderKey = ref(0)
const currentSchema = ref<object>(cloneSchema(props.modelValue))
const jsonText = ref<string>(JSON.stringify(props.modelValue, null, 2))
const jsonError = ref<string | null>(null)

let builder: FormioBuilderInstance | null = null
let cancelled = false

// Mount and all subsequent writes share a queue. A newer edit invalidates work
// that has not started yet. An in-flight setForm can still change the canvas,
// so keep track of whether it has been reconciled with the accepted schema.
let setFormQueue: Promise<void> = Promise.resolve()
let revision = 0
let canvasDirty = false

function cloneSchema<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

function syncOptionSources(): void {
  registerScopedOptionSources(instanceScopeId, {
    ...(props.credentialTemplates
      ? { [INJI_CREDENTIAL_TEMPLATES_SOURCE]: credentialTemplateSource(props.credentialTemplates) }
      : {}),
    ...props.options?.optionSources,
  })
}

function syncValidators(validators?: FormioBuilderExtensionConfig['validators']): void {
  registerScopedCustomValidators(instanceScopeId, validators)
}

function syncEditFormTabs(tabs?: FormioBuilderExtensionConfig['editFormTabs']): void {
  registerScopedEditFormTabs(instanceScopeId, tabs ?? [])
  if (tabs?.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    applyEditFormTabs((Formio as any).Components)
  }
}

function publishSchema(next: object): void {
  currentSchema.value = next
  if (mode.value !== 'json') {
    jsonText.value = JSON.stringify(next, null, 2)
    jsonError.value = null
  }
  // Keep an independent snapshot in case the parent later edits its model in place.
  emit('update:modelValue', cloneSchema(next))
}

function onBuilderChange(event: unknown): void {
  // Webform shares the builder's event bus. Its delayed change payload is
  // submission data, while WebformBuilder emits the form on save/remove/move.
  if (!builder || canvasDirty || !Array.isArray((event as { components?: unknown })?.components)) {
    return
  }
  publishSchema(cloneSchema(builder.schema))
  applyPaletteFilter(paletteSearch.value)
}

type CanvasUpdate = { source: 'json' | 'model'; schema: object } | { source: 'restore' }

function setCanvas(instance: FormioBuilderInstance, schema: object): Promise<void> {
  // An empty wizard draft may receive a default submit button. An explicit
  // component list, including an empty list, must round-trip unchanged.
  if (instance.options) instance.options.noDefaultSubmitButton = 'components' in schema
  return instance.setForm(cloneSchema(schema))
}

function enqueueSetForm(update: CanvasUpdate): Promise<void> {
  const seq = ++revision
  const task = setFormQueue.then(async () => {
    if (!builder || cancelled || seq !== revision) return
    if (update.source === 'restore' && !canvasDirty) return
    const next = update.source === 'restore' ? currentSchema.value : update.schema
    canvasDirty = true
    try {
      await setCanvas(builder, next)
      if (cancelled || seq !== revision) return
      if (update.source === 'json') {
        jsonError.value = null
        publishSchema(next)
      }
    } catch (err) {
      if (cancelled || seq !== revision) return
      if (update.source !== 'json') throw err
      jsonError.value = err instanceof Error ? err.message : 'Failed to apply schema.'
      // Some Form.io errors occur after it has already replaced its form.
      await setCanvas(builder, currentSchema.value)
    } finally {
      if (seq === revision) canvasDirty = false
      applyPaletteFilter(paletteSearch.value)
    }
  })
  setFormQueue = task.catch(() => {})
  return task
}

async function applySchema(next: object): Promise<void> {
  // Skip only the echo of the currently accepted value.
  if (JSON.stringify(next) === JSON.stringify(currentSchema.value)) return
  currentSchema.value = cloneSchema(next)
  jsonText.value = JSON.stringify(next, null, 2)
  jsonError.value = null
  canvasDirty = true
  await enqueueSetForm({ source: 'model', schema: currentSchema.value })
}

function applyPaletteFilter(query: string): void {
  const root = mountEl.value
  if (!root) return
  const term = query.trim().toLowerCase()
  const buttons = root.querySelectorAll<HTMLElement>('.formcomponent')
  for (const btn of buttons) {
    const label = (btn.textContent ?? '').toLowerCase()
    const visible = term.length === 0 || label.includes(term)
    btn.hidden = !visible
    btn.style.display = visible ? '' : 'none'
  }

  const panels = root.querySelectorAll<HTMLElement>('.form-builder-panel')
  for (const panel of panels) {
    const panelButtons = panel.querySelectorAll<HTMLElement>('.formcomponent')
    const anyVisible = Array.from(panelButtons).some((btn) => !btn.hidden)
    panel.hidden = !anyVisible
    panel.style.display = anyVisible ? '' : 'none'

    const collapseEl = panel.querySelector<HTMLElement>('.collapse')
    const toggleBtn = panel.querySelector<HTMLElement>('.builder-group-button')

    if (term.length > 0) {
      if (!savedPanelStates.has(panel)) {
        savedPanelStates.set(panel, {
          expanded: toggleBtn?.getAttribute('aria-expanded') ?? null,
          hadShowClass: collapseEl?.classList.contains('show') ?? false,
          inlineDisplay: collapseEl?.style.display ?? '',
        })
      }
      if (anyVisible) {
        if (collapseEl) {
          collapseEl.classList.add('show')
          collapseEl.style.display = 'inherit'
        }
        toggleBtn?.setAttribute('aria-expanded', 'true')
      }
    } else {
      const prior = savedPanelStates.get(panel)
      if (prior) {
        if (collapseEl) {
          collapseEl.classList.toggle('show', prior.hadShowClass)
          collapseEl.style.display = prior.inlineDisplay
        }
        if (toggleBtn) {
          if (prior.expanded === null) {
            toggleBtn.removeAttribute('aria-expanded')
          } else {
            toggleBtn.setAttribute('aria-expanded', prior.expanded)
          }
        }
      }
    }
  }

  if (term.length === 0) {
    savedPanelStates.clear()
  }
}

function onJsonInput(event: Event): Promise<void> {
  const raw = (event.target as HTMLTextAreaElement).value
  jsonText.value = raw
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      jsonError.value = 'Schema must be a JSON object.'
    } else if (!Array.isArray((parsed as { components?: unknown }).components)) {
      jsonError.value = 'Schema must include a "components" array.'
    } else {
      return enqueueSetForm({ source: 'json', schema: parsed })
    }
  } catch (err) {
    jsonError.value = err instanceof Error ? err.message : 'Invalid JSON'
  }
  // A newer valid edit supersedes this restoration before it starts.
  return enqueueSetForm({ source: 'restore' })
}

async function mountBuilder(): Promise<void> {
  if (!mountEl.value) return
  loadBuilderAssets()
  syncOptionSources()
  syncValidators(props.options?.validators)
  registerBuilderComponents()
  syncEditFormTabs(props.options?.editFormTabs)

  const initialSchema = cloneSchema(props.modelValue)
  const builderOptions = {
    ...buildFormioBuilderOptions(props.options),
    idpassBuilderScope: instanceScopeId,
    editForm: scopedEditFormOverrides(Formio.Components, instanceScopeId),
    // Keep Form.io's default submit button for brand-new wizard drafts only.
    noDefaultSubmitButton: 'components' in initialSchema,
  }
  const instance = (await Formio.builder(
    mountEl.value,
    initialSchema,
    builderOptions,
  )) as unknown as FormioBuilderInstance
  if (cancelled) {
    await instance.destroy()
    return
  }
  builder = instance
  builder.on('change', onBuilderChange)
  applyPaletteFilter(paletteSearch.value)
}

onMounted(() => {
  setFormQueue = mountBuilder()
  return setFormQueue
})

watch(
  () => props.modelValue,
  async (next) => {
    await applySchema(next)
  },
  { deep: true },
)

watch([() => props.credentialTemplates, () => props.options?.optionSources], syncOptionSources, {
  deep: true,
})

watch(currentSchema, () => {
  if (mode.value === 'preview') previewRenderKey.value += 1
})

watch(
  () => props.options?.editFormTabs,
  (tabs) => {
    syncEditFormTabs(tabs)
  },
  { deep: true },
)

watch(
  () => props.options?.validators,
  (validators) => {
    syncValidators(validators)
  },
  { deep: true },
)

watch(paletteSearch, (query) => {
  applyPaletteFilter(query)
})

watch(mode, (nextMode) => {
  if (nextMode === 'preview') {
    previewRenderKey.value += 1
  } else if (nextMode === 'json') {
    jsonText.value = JSON.stringify(currentSchema.value, null, 2)
    jsonError.value = null
  } else if (nextMode === 'design') {
    applyPaletteFilter(paletteSearch.value)
  }
})

onBeforeUnmount(() => {
  cancelled = true
  unregisterScopedOptionSources(instanceScopeId)
  unregisterScopedCustomValidators(instanceScopeId)
  unregisterScopedEditFormTabs(instanceScopeId)
  savedPanelStates.clear()
  // Vue does not await async unmount hooks; fire-and-forget.
  builder?.destroy()
  builder = null
})
</script>

<style scoped>
.formio-builder-shell {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 100%;
  background-color: var(--background);
}

.formio-builder-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--spacing-md, 1rem);
  padding: var(--spacing-sm, 0.5rem) var(--spacing-md, 1rem);
  background-color: var(--surface, #ffffff);
  border-bottom: 1px solid var(--border-light, #dfe3e8);
}

.formio-builder-toolbar__search {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs, 0.25rem);
  padding: 0 var(--spacing-sm, 0.5rem);
  border: 1px solid var(--border-default, #c4cdd5);
  border-radius: var(--radius-md, 0.375rem);
  background-color: var(--surface, #ffffff);
  min-width: 220px;
}

.formio-builder-toolbar__search:focus-within {
  border-color: var(--brand, #ff6d37);
  box-shadow: var(--focus-ring, 0 0 0 3px rgba(255, 109, 55, 0.25));
}

.formio-builder-toolbar__search-icon {
  color: var(--text-muted, #64748b);
}

.formio-builder-toolbar__search-input {
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-main, #1a202c);
  font-size: var(--font-size-sm, 0.875rem);
  padding: 0.35rem 0.25rem;
  width: 100%;
}

.formio-builder-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.formio-builder-host {
  flex: 1;
  width: 100%;
  height: 100%;
  min-height: 100%;
}

.formio-builder-preview {
  flex: 1;
  padding: var(--spacing-lg, 1.5rem);
  overflow: auto;
}

.formio-builder-preview__frame {
  width: 100%;
  background-color: var(--surface, #ffffff);
  border: 1px solid var(--border-light, #dfe3e8);
  border-radius: var(--radius-lg, 0.5rem);
  box-shadow: var(--shadow-card, none);
  padding: var(--spacing-lg, 1.5rem);
  transition: max-width var(--transition-normal, 200ms ease);
}

.formio-builder-preview--mobile .formio-builder-preview__frame {
  max-width: 390px;
  margin: 0 auto;
}

.formio-builder-json {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: var(--spacing-md, 1rem);
  min-height: 0;
}

.formio-builder-json__editor {
  flex: 1;
  width: 100%;
  min-height: 420px;
  padding: var(--spacing-md, 1rem);
  font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: var(--font-size-sm, 0.875rem);
  line-height: 1.5;
  color: var(--text-main, #1a202c);
  background-color: var(--surface, #ffffff);
  border: 1px solid var(--border-default, #c4cdd5);
  border-radius: var(--radius-md, 0.375rem);
  resize: vertical;
}

.formio-builder-json__editor:focus {
  border-color: var(--brand, #ff6d37);
  box-shadow: var(--focus-ring, 0 0 0 3px rgba(255, 109, 55, 0.25));
  outline: none;
}
</style>
