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
        :disabled="busy"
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
      <div v-if="busy" class="formio-builder-loading" role="status" data-testid="builder-loading">
        <v-progress-linear indeterminate color="primary" />
        <span class="formio-builder-loading__text">Loading form design…</span>
      </div>
      <v-alert
        v-if="mode === 'design' && canvasError"
        type="error"
        variant="tonal"
        density="compact"
        class="ma-4"
        data-testid="builder-canvas-error"
      >
        {{ canvasError }}
        <template #append>
          <v-btn size="small" variant="text" @click="loadDesign(currentSchema, 'model')">
            Try again
          </v-btn>
        </template>
      </v-alert>
      <div
        v-show="mode === 'design'"
        ref="hostEl"
        class="formio-builder-host"
        :class="{ 'formio-builder-host--busy': busy }"
        :inert="busy"
      />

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
          ref="jsonEl"
          :value="jsonText"
          class="formio-builder-json__editor"
          spellcheck="false"
          aria-label="Form schema JSON"
          data-testid="builder-json-editor"
          @input="onJsonInput"
          @blur="showAcceptedJson"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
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
import { ensureSubmitButton, needsSubmitButton } from '@/formio/submitButton'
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
  /** While true the latest design is still loading, so the parent must not save. */
  'update:busy': [busy: boolean]
}>()

/** Form.io waits forever for a component script that never arrives. */
const LOAD_TIMEOUT_MS = 15_000

const instanceScopeId = createBuilderScopeId()
const savedPanelStates = new Map<
  HTMLElement,
  { expanded: string | null; hadShowClass: boolean; inlineDisplay: string }
>()

const hostEl = ref<HTMLDivElement | null>(null)
const jsonEl = ref<HTMLTextAreaElement | null>(null)
const mode = ref<BuilderMode>('design')
const paletteSearch = ref('')
const previewViewport = ref<PreviewViewport>('desktop')
const previewRenderKey = ref(0)
/** The last accepted design. The preview, the JSON pane and the canvas all show this one. */
const currentSchema = shallowRef<object>(ensureSubmitButton(props.modelValue))
const jsonText = ref<string>(JSON.stringify(currentSchema.value, null, 2))
const jsonError = ref<string | null>(null)
const canvasError = ref<string | null>(null)
const busy = ref(true)

// A design is never applied to the canvas in place. Each one gets a new builder next to the current
// one and replaces it once loaded, unless a newer design has been requested by then. A slow, failed
// or outdated design therefore leaves the current canvas alone, and the builder always matches the
// design's `display`.
interface Canvas {
  element: HTMLElement
  instance: FormioBuilderInstance
  /** The accepted design this canvas shows. */
  schema: object
}
let canvas: Canvas | null = null
let revision = 0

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

/** Shows the accepted design in the JSON pane, but never under the cursor of someone typing. */
function showAcceptedJson(): void {
  if (jsonError.value || busy.value || document.activeElement === jsonEl.value) return
  jsonText.value = JSON.stringify(currentSchema.value, null, 2)
}

function publishSchema(next: object): void {
  currentSchema.value = next
  // Keep an independent snapshot in case the parent later edits its model in place.
  emit('update:modelValue', cloneSchema(next))
}

function onCanvasChange(instance: FormioBuilderInstance, schema: object): void {
  if (!canvas || canvas.instance !== instance || busy.value) return
  const submitRemoved = needsSubmitButton(schema)
  const next = ensureSubmitButton(schema)
  publishSchema(next)
  if (submitRemoved) {
    // The published design has its button back, so show that one.
    void loadDesign(next, 'model')
    return
  }
  canvas.schema = next
  applyPaletteFilter(paletteSearch.value)
}

function listenToCanvas(instance: FormioBuilderInstance): void {
  instance.on('change', (event) => {
    // Webform shares the builder's event bus. Its delayed change payload is
    // submission data, while WebformBuilder emits the form on save/remove/move.
    if (Array.isArray((event as { components?: unknown })?.components)) {
      onCanvasChange(instance, instance.schema)
    }
  })
  // Form.io reorders the canvas on every arrow key without emitting anything.
  const place = instance.updateComponentPlacement
  instance.updateComponentPlacement = (up) => {
    place.call(instance, up)
    // Until the move ends, `schema` still has the old order of the top-level components.
    const order = instance.form.components.map(({ key }) => key)
    const { schema } = instance
    schema.components.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
    onCanvasChange(instance, schema)
  }
}

/** Ends what Form.io keeps going outside the canvas: the settings dialog and keyboard moves. */
function endInteraction(instance: FormioBuilderInstance): void {
  instance.dialog?.close()
  const moving = instance.selectedComponent
  if (moving?.element?.parentNode) instance.stopMoving(moving)
}

function discardCanvas(): void {
  if (!canvas) return
  const { element, instance } = canvas
  // First, so that nothing the builder emits while closing counts as an edit.
  canvas = null
  endInteraction(instance)
  void instance.destroy()
  element.remove()
  savedPanelStates.clear()
}

async function createCanvas(host: HTMLElement, schema: object): Promise<Canvas> {
  const element = document.createElement('div')
  element.hidden = true
  host.append(element)
  const loading = Formio.builder(element, cloneSchema(schema), {
    ...buildFormioBuilderOptions(props.options),
    idpassBuilderScope: instanceScopeId,
    editForm: scopedEditFormOverrides(Formio.Components, instanceScopeId),
    // ensureSubmitButton applies one rule to the canvas and the saved design.
    noDefaultSubmitButton: true,
  }) as unknown as Promise<FormioBuilderInstance>
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('A component took too long to load.')),
      LOAD_TIMEOUT_MS,
    )
  })
  try {
    return { element, schema, instance: await Promise.race([loading, timeout]) }
  } catch (err) {
    element.remove()
    // It may still finish later, with nowhere to go.
    loading.then((late) => late.destroy()).catch(() => {})
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function loadDesign(schema: object, source: 'model' | 'json'): Promise<void> {
  const seq = ++revision
  busy.value = true
  canvasError.value = null
  if (canvas) endInteraction(canvas.instance)
  try {
    // Edits made in the same turn only need the last one built.
    await Promise.resolve()
    if (seq !== revision || !hostEl.value) return
    const next = await createCanvas(hostEl.value, schema)
    if (seq !== revision) {
      void next.instance.destroy()
      next.element.remove()
      return
    }
    discardCanvas()
    canvas = next
    next.element.hidden = false
    listenToCanvas(next.instance)
    if (source === 'json') {
      jsonError.value = null
      publishSchema(schema)
    }
    applyPaletteFilter(paletteSearch.value)
  } catch (err) {
    if (seq !== revision) return
    const reason = err instanceof Error ? err.message : 'The design could not be loaded.'
    if (source === 'json') {
      jsonError.value = `${reason} The last accepted design is unchanged.`
    }
    if (canvas?.schema !== currentSchema.value) {
      discardCanvas()
      canvasError.value = `${reason} The design is unchanged, but it cannot be edited here until it loads.`
    }
  } finally {
    if (seq === revision) {
      busy.value = false
      showAcceptedJson()
    }
  }
}

/** Drops a JSON draft that is still loading and returns to the accepted design. */
function keepCurrentDesign(): void {
  if (canvas?.schema !== currentSchema.value) {
    if (!canvasError.value) void loadDesign(currentSchema.value, 'model')
    return
  }
  revision++
  busy.value = false
}

const isSameDesign = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b)

function applyModel(model: object): void {
  const next = ensureSubmitButton(model)
  // Skip the echo of the currently accepted value.
  if (isSameDesign(next, currentSchema.value)) return
  currentSchema.value = next
  jsonText.value = JSON.stringify(next, null, 2)
  jsonError.value = null
  void loadDesign(next, 'model')
}

function applyPaletteFilter(query: string): void {
  const root = canvas?.element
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

function onJsonInput(event: Event): void {
  const raw = (event.target as HTMLTextAreaElement).value
  jsonText.value = raw
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      jsonError.value = 'Schema must be a JSON object.'
    } else if (!Array.isArray((parsed as { components?: unknown }).components)) {
      jsonError.value = 'Schema must include a "components" array.'
    } else {
      const next = ensureSubmitButton(parsed)
      if (isSameDesign(next, currentSchema.value)) {
        jsonError.value = null
        keepCurrentDesign()
      } else {
        void loadDesign(next, 'json')
      }
      return
    }
  } catch (err) {
    jsonError.value = err instanceof Error ? err.message : 'Invalid JSON'
  }
  keepCurrentDesign()
}

// Synchronous, so a save cannot slip in between an edit and the next render.
watch(busy, (value) => emit('update:busy', value), { immediate: true, flush: 'sync' })

onMounted(() => {
  loadBuilderAssets()
  syncOptionSources()
  syncValidators(props.options?.validators)
  registerBuilderComponents()
  syncEditFormTabs(props.options?.editFormTabs)
  void loadDesign(currentSchema.value, 'model')
})

watch(() => props.modelValue, applyModel, { deep: true })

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
  // Otherwise arrow keys pressed in the JSON pane would still move the component.
  if (canvas) endInteraction(canvas.instance)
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
  // Whatever is still loading is now outdated and destroys itself when it settles.
  revision++
  discardCanvas()
  unregisterScopedOptionSources(instanceScopeId)
  unregisterScopedCustomValidators(instanceScopeId)
  unregisterScopedEditFormTabs(instanceScopeId)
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
  position: relative;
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

.formio-builder-host--busy {
  opacity: 0.5;
}

/* Over the content, so that loading each JSON edit does not move the editor. */
.formio-builder-loading {
  position: absolute;
  inset: 0 0 auto;
  z-index: 1;
  pointer-events: none;
}

.formio-builder-loading__text {
  float: right;
  padding: var(--spacing-xs, 0.25rem) var(--spacing-md, 1rem);
  background-color: var(--surface, #ffffff);
  color: var(--text-muted, #64748b);
  font-size: var(--font-size-sm, 0.875rem);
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
