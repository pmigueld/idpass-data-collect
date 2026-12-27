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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import FormioBuilder from '../FormioBuilder.vue'
import { getOptionSourceValues } from '@/formio/extensions'
import { getRegisteredEditFormTabs } from '@/formio/editFormTabs'

const vuetify = createVuetify()

// Capture handlers registered with builder.on(...) so the test can fire them.
type Handler = (event: unknown) => void
const handlers = new Map<string, Handler[]>()

const builderInstance = {
  schema: { components: [] as unknown[] },
  setForm: vi.fn(async () => {}),
  on: vi.fn((event: string, handler: Handler) => {
    const list = handlers.get(event) ?? []
    list.push(handler)
    handlers.set(event, list)
  }),
  destroy: vi.fn(),
}

const builderMock = vi.fn<
  (element: HTMLElement, schema: object, options?: object) => Promise<typeof builderInstance>
>(async () => builderInstance)

vi.mock('@formio/js', () => ({
  Formio: {
    builder: (...args: unknown[]) => builderMock(...(args as [HTMLElement, object, object?])),
    createForm: vi.fn(async () => ({ destroy: vi.fn() })),
    Components: { components: {} },
    Validator: { validators: {} },
  },
}))

vi.mock('@/formio/loadBuilderAssets', () => ({
  loadBuilderAssets: vi.fn(),
}))

// Custom-component registration touches the real Formio.Components registry,
// which the @formio/js mock above does not provide. These tests cover the
// builder lifecycle, not registration (verified via e2e), so stub it out.
vi.mock('@/formio/builderComponents', () => ({
  registerBuilderComponents: vi.fn(),
  credentialTemplateSource: vi.fn(),
  INJI_CREDENTIAL_TEMPLATES_SOURCE: 'injiCredentialTemplates',
}))

describe('FormioBuilder', () => {
  beforeEach(() => {
    handlers.clear()
    builderInstance.schema = { components: [] }
    builderInstance.setForm.mockClear()
    builderInstance.on.mockClear()
    builderInstance.destroy.mockClear()
    builderMock.mockClear()
  })

  afterEach(() => {
    handlers.clear()
  })

  it('mounts the builder with the initial schema', async () => {
    const initial = { components: [{ type: 'textfield', key: 'name', label: 'Name' }] }
    mount(FormioBuilder, {
      props: { modelValue: initial },
      global: { plugins: [vuetify] },
    })
    await flushPromises()
    expect(builderMock).toHaveBeenCalledTimes(1)
    const [el, schema] = builderMock.mock.calls[0]
    expect(el).toBeInstanceOf(HTMLElement)
    expect(schema).toEqual(initial)
  })

  it('emits update:modelValue when the builder fires change', async () => {
    const initial = { components: [] }
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: initial },
      global: { plugins: [vuetify] },
    })
    await flushPromises()
    builderInstance.schema = { components: [{ type: 'textfield', key: 'a' }] }
    handlers.get('change')?.forEach((h) => h(builderInstance.schema))
    await flushPromises()
    const emitted = wrapper.emitted('update:modelValue')
    expect(emitted).toBeTruthy()
    expect(emitted![emitted!.length - 1][0]).toEqual({
      components: [{ type: 'textfield', key: 'a' }],
    })
  })

  it('destroys the builder instance on unmount', async () => {
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: { components: [] } },
      global: { plugins: [vuetify] },
    })
    await flushPromises()
    wrapper.unmount()
    await flushPromises()
    expect(builderInstance.destroy).toHaveBeenCalledTimes(1)
  })

  it('calls setForm when modelValue prop changes after mount', async () => {
    const initial = { components: [] }
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: initial },
      global: { plugins: [vuetify] },
    })
    await flushPromises()
    builderInstance.setForm.mockClear()
    await wrapper.setProps({
      modelValue: { components: [{ type: 'textfield', key: 'new', label: 'New' }] },
    })
    await flushPromises()
    expect(builderInstance.setForm).toHaveBeenCalledTimes(1)
    const calls = builderInstance.setForm.mock.calls as unknown as object[][]
    expect(calls[0][0]).toEqual({
      components: [{ type: 'textfield', key: 'new', label: 'New' }],
    })
  })

  it('suppresses the change echo triggered by setForm', async () => {
    const initial = { components: [] }
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: initial },
      global: { plugins: [vuetify] },
    })
    await flushPromises()
    // Simulate the parent pushing a new schema. The watcher calls setForm,
    // which under @formio/js fires `change`. The wrapper must NOT re-emit
    // that echo back to the parent.
    builderInstance.setForm.mockImplementationOnce((async (...args: unknown[]) => {
      const [s] = args as [object]
      builderInstance.schema = JSON.parse(JSON.stringify(s))
      handlers.get('change')?.forEach((h) => h(builderInstance.schema))
    }) as () => Promise<void>)
    await wrapper.setProps({
      modelValue: { components: [{ type: 'textfield', key: 'x' }] },
    })
    await flushPromises()
    const emittedAfter = (wrapper.emitted('update:modelValue') ?? []).length
    // Reset: no emit should have happened after the prop-driven setForm.
    // (Earlier emits during mount, if any, would only count as 0 or 1 baseline.)
    // We assert by checking emit count did not grow due to the synthetic
    // change echo above.
    const baselineMount = 0
    expect(emittedAfter).toBe(baselineMount)
  })

  it('does not call setForm when modelValue is our own emitted echo', async () => {
    const initial = { components: [] }
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: initial },
      global: { plugins: [vuetify] },
    })
    await flushPromises()
    builderInstance.schema = { components: [{ type: 'textfield', key: 'x' }] }
    // Simulate a user edit inside the builder: fire `change`. The wrapper
    // should emit the new schema. The parent then re-binds it to modelValue —
    // simulated here via setProps. The wrapper must NOT call setForm again,
    // because that would re-render the builder from its own current state.
    handlers.get('change')?.forEach((h) => h(builderInstance.schema))
    await flushPromises()
    const emitted = wrapper.emitted('update:modelValue')
    expect(emitted).toBeTruthy()
    const echoed = emitted![emitted!.length - 1][0]
    builderInstance.setForm.mockClear()
    await wrapper.setProps({ modelValue: echoed as object })
    await flushPromises()
    expect(builderInstance.setForm).not.toHaveBeenCalled()
  })

  it('destroys builder created during mount even if unmounted before mount resolves', async () => {
    // Block the Formio.builder() promise so we can unmount mid-flight.
    let resolveBuilder: (v: typeof builderInstance) => void = () => {}
    const pending = new Promise<typeof builderInstance>((resolve) => {
      resolveBuilder = resolve
    })
    builderMock.mockImplementationOnce(() => pending)
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: { components: [] } },
      global: { plugins: [vuetify] },
    })
    // Unmount before Formio.builder() resolves.
    wrapper.unmount()
    // Now resolve the in-flight builder.
    resolveBuilder(builderInstance)
    await flushPromises()
    // The created builder must have been destroyed despite never being assigned
    // to the component's `builder` ref.
    expect(builderInstance.destroy).toHaveBeenCalledTimes(1)
  })

  it('forwards palette options from the options prop to Formio.builder', async () => {
    mount(FormioBuilder, {
      props: {
        modelValue: { components: [] },
        options: {
          palette: {
            includeGroups: ['basic'],
          },
        },
      },
      global: { plugins: [vuetify] },
    })
    await flushPromises()
    expect(builderMock).toHaveBeenCalledTimes(1)
    const [, , opts] = builderMock.mock.calls[0]
    expect(opts).toMatchObject({
      builder: {
        advanced: false,
        layout: false,
        data: false,
        premium: false,
      },
    })
  })

  it('switches between Design, Preview (Desktop/Mobile), and JSON modes', async () => {
    const initial = { components: [{ type: 'textfield', key: 'firstName', label: 'First Name' }] }
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: initial },
      global: { plugins: [vuetify] },
    })
    await flushPromises()

    // Switch to Preview mode and toggle Mobile viewport.
    await wrapper.get('[data-testid="builder-mode-preview"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="builder-preview-pane"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="builder-preview-pane"]').classes()).not.toContain(
      'formio-builder-preview--mobile',
    )

    await wrapper.get('[data-testid="builder-preview-mobile"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="builder-preview-pane"]').classes()).toContain(
      'formio-builder-preview--mobile',
    )

    // Switch to JSON mode, test invalid JSON error and valid JSON sync.
    await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
    await flushPromises()
    const editor = wrapper.get('[data-testid="builder-json-editor"]')
    await editor.setValue('{ invalid json')
    await flushPromises()
    expect(wrapper.find('[data-testid="builder-json-error"]').exists()).toBe(true)

    const updated = { components: [{ type: 'number', key: 'age', label: 'Age' }] }
    await editor.setValue(JSON.stringify(updated, null, 2))
    await flushPromises()
    expect(wrapper.find('[data-testid="builder-json-error"]').exists()).toBe(false)
    const emitted = wrapper.emitted('update:modelValue')
    expect(emitted).toBeTruthy()
    expect(emitted![emitted!.length - 1][0]).toEqual(updated)
    expect(builderInstance.setForm).toHaveBeenCalledWith(updated)
  })

  it('filters visible palette components via the Design mode search input', async () => {
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: { components: [] } },
      global: { plugins: [vuetify] },
    })
    await flushPromises()

    const host = wrapper.get('.formio-builder-host').element as HTMLElement
    host.innerHTML = `
      <div class="form-builder-panel">
        <button class="builder-group-button" aria-expanded="false">Basic</button>
        <div class="collapse" style="display: none">
          <span class="formcomponent">Text Field</span>
          <span class="formcomponent">Date / Time</span>
        </div>
      </div>
    `

    const search = wrapper.get('[data-testid="builder-palette-search"]')
    await search.setValue('date')
    await flushPromises()

    const buttons = host.querySelectorAll<HTMLElement>('.formcomponent')
    const collapse = host.querySelector<HTMLElement>('.collapse')!
    const toggleBtn = host.querySelector<HTMLElement>('.builder-group-button')!
    expect(buttons[0].hidden).toBe(true)
    expect(buttons[1].hidden).toBe(false)
    // Collapsed group expands (including inline display) while searching.
    expect(collapse.classList.contains('show')).toBe(true)
    expect(collapse.style.display).toBe('inherit')
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')

    await search.setValue('')
    await flushPromises()
    expect(buttons[0].hidden).toBe(false)
    expect(buttons[1].hidden).toBe(false)
    // Prior collapsed state and inline display are restored when search is cleared.
    expect(collapse.classList.contains('show')).toBe(false)
    expect(collapse.style.display).toBe('none')
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
  })

  it('ignores stale valid JSON setForm resolution after subsequent invalid JSON input', async () => {
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: { components: [] } },
      global: { plugins: [vuetify] },
    })
    await flushPromises()

    await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
    await flushPromises()
    const editor = wrapper.get('[data-testid="builder-json-editor"]')

    let resolveSetForm!: () => void
    builderInstance.setForm.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSetForm = resolve
        }),
    )

    // 1. Enter valid JSON while setForm stays pending.
    await editor.setValue(JSON.stringify({ components: [{ type: 'textfield', key: 'a' }] }))
    // 2. Immediately enter invalid JSON before the first setForm resolves.
    await editor.setValue('{ broken')
    await flushPromises()
    expect(wrapper.find('[data-testid="builder-json-error"]').exists()).toBe(true)

    // 3. Resolve the stale setForm — must NOT clear jsonError or emit stale schema.
    resolveSetForm()
    await flushPromises()
    expect(wrapper.find('[data-testid="builder-json-error"]').exists()).toBe(true)
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
    expect(builderInstance.setForm).toHaveBeenLastCalledWith({ components: [] })
  })

  it('skips queued JSON superseded by an invalid edit before work starts', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    await flushPromises()
    await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
    const editor = wrapper.get('textarea')
    const valid = editor.setValue('{"components":[{"type":"number","key":"age"}]}')
    const invalid = editor.setValue('{')
    await Promise.all([valid, invalid])
    await flushPromises()
    expect(builderInstance.setForm).not.toHaveBeenCalled()
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
    wrapper.unmount()
  })

  it('cleans up scoped optionSources and editFormTabs on unmount', async () => {
    const wrapper = mount(FormioBuilder, {
      props: {
        modelValue: { components: [] },
        options: {
          optionSources: {
            scopedList: () => [{ label: 'A', value: 'a' }],
          },
          editFormTabs: [
            {
              key: 'scopedBuilderTab',
              label: 'Scoped Tab',
              build: () => ({ key: 'scopedBuilderTab', label: 'Scoped Tab', components: [] }),
            },
          ],
        },
      },
      global: { plugins: [vuetify] },
    })
    await flushPromises()

    const { idpassBuilderScope: scope } = builderMock.mock.calls[0][2] as {
      idpassBuilderScope: string
    }
    expect(getOptionSourceValues('scopedList', scope)).toEqual([{ label: 'A', value: 'a' }])
    expect(getRegisteredEditFormTabs(scope).some((t) => t.key === 'scopedBuilderTab')).toBe(true)

    wrapper.unmount()
    await flushPromises()

    expect(getOptionSourceValues('scopedList', scope)).toEqual([])
    expect(getRegisteredEditFormTabs(scope).some((t) => t.key === 'scopedBuilderTab')).toBe(false)
  })

  it('rejects JSON without a components array and surfaces setForm errors without corrupting schema', async () => {
    const initial = { components: [{ type: 'textfield', key: 'a', label: 'A' }] }
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: initial },
      global: { plugins: [vuetify] },
    })
    await flushPromises()

    await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
    await flushPromises()
    const editor = wrapper.get('[data-testid="builder-json-editor"]')

    // Missing `components` array is rejected before calling setForm or emitting.
    await editor.setValue(JSON.stringify({ title: 'No components' }))
    await flushPromises()
    expect(wrapper.get('[data-testid="builder-json-error"]').text()).toContain('components')
    expect(builderInstance.setForm).not.toHaveBeenCalled()

    // Rejected setForm surfaces an error and does not emit corrupted schema.
    builderInstance.setForm.mockRejectedValueOnce(new Error('Form.io rejected schema'))
    await editor.setValue(JSON.stringify({ components: [{ type: 'bad' }] }))
    await flushPromises()
    expect(wrapper.get('[data-testid="builder-json-error"]').text()).toContain(
      'Form.io rejected schema',
    )
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
  })
})
