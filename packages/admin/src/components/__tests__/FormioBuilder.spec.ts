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

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import FormioBuilder from '../FormioBuilder.vue'
import { getOptionSourceValues } from '@/formio/extensions'
import { getRegisteredEditFormTabs } from '@/formio/editFormTabs'

const vuetify = createVuetify()

// Every design gets its own builder, so the mock hands out a new one each time.
function createBuilder(schema: object) {
  const handlers: ((event: unknown) => void)[] = []
  const instance = {
    schema: JSON.parse(JSON.stringify(schema)) as { components: unknown[] },
    on: vi.fn((_event: string, handler: (event: unknown) => void) => handlers.push(handler)),
    destroy: vi.fn(),
    updateComponentPlacement: vi.fn(),
    /** A finished edit in the canvas. */
    edit(components: unknown[]) {
      instance.schema = { ...instance.schema, components }
      handlers.forEach((handler) => handler(instance.schema))
    },
  }
  return instance
}

const builders: ReturnType<typeof createBuilder>[] = []
const builderMock = vi.fn<
  (element: HTMLElement, schema: object, options?: object) => Promise<object>
>(async (_element, schema) => {
  const builder = createBuilder(schema)
  builders.push(builder)
  return builder
})

const submit = {
  type: 'button',
  label: 'Submit',
  key: 'submit',
  size: 'md',
  block: false,
  action: 'submit',
  disableOnInvalid: true,
  theme: 'primary',
}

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
    builders.length = 0
    builderMock.mockClear()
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
    expect(schema).toEqual({ components: [...initial.components, submit] })
  })

  it('emits update:modelValue when the builder fires change', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    await flushPromises()
    const components = [{ type: 'textfield', key: 'a' }, submit]
    builders[0].edit(components)
    expect(wrapper.emitted('update:modelValue')).toEqual([[{ components }]])
  })

  it('shows the Submit button again when an edit removes it', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [submit] } } })
    await flushPromises()
    const name = { type: 'textfield', key: 'name' }
    builders[0].edit([name])
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')).toEqual([[{ components: [name, submit] }]])
    expect(builders).toHaveLength(2)
    expect(builders[1].schema).toEqual({ components: [name, submit] })
    expect(builders[0].destroy).toHaveBeenCalledTimes(1)
  })

  it('destroys the builder instance on unmount', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    await flushPromises()
    wrapper.unmount()
    expect(builders[0].destroy).toHaveBeenCalledTimes(1)
  })

  it('replaces the builder when the parent sets another design, without echoing it', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    await flushPromises()
    const modelValue = { components: [{ type: 'textfield', key: 'new', label: 'New' }, submit] }
    await wrapper.setProps({ modelValue })
    await flushPromises()
    expect(builders).toHaveLength(2)
    expect(builders[1].schema).toEqual(modelValue)
    expect(builders[0].destroy).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
  })

  it('keeps the builder when modelValue is our own emitted echo', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    await flushPromises()
    builders[0].edit([{ type: 'textfield', key: 'x' }, submit])
    await wrapper.setProps({ modelValue: wrapper.emitted('update:modelValue')![0][0] as object })
    await flushPromises()
    expect(builders).toHaveLength(1)
  })

  it('reports when it is busy, starting before the first design has loaded', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    expect(wrapper.emitted('update:busy')).toEqual([[true]])
    await flushPromises()
    expect(wrapper.emitted('update:busy')).toEqual([[true], [false]])
    await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
    const input = wrapper
      .get('textarea')
      .setValue('{"components":[{"type":"number","key":"age","label":"Age"}]}')
    expect(wrapper.emitted('update:busy')!.at(-1)).toEqual([true])
    await input
    await flushPromises()
    expect(wrapper.emitted('update:busy')!.at(-1)).toEqual([false])
  })

  it('destroys builder created during mount even if unmounted before mount resolves', async () => {
    const builder = createBuilder({ components: [] })
    let resolveBuilder!: (value: object) => void
    builderMock.mockImplementationOnce(() => new Promise((resolve) => (resolveBuilder = resolve)))
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    await flushPromises()
    wrapper.unmount()
    resolveBuilder(builder)
    await flushPromises()
    expect(builder.destroy).toHaveBeenCalledTimes(1)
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
    const accepted = { components: [...updated.components, submit] }
    expect(emitted![emitted!.length - 1][0]).toEqual(accepted)
    expect(builders.at(-1)!.schema).toEqual(accepted)
    // The JSON shows the design that will be saved, including the button that was added.
    expect(JSON.parse((editor.element as HTMLTextAreaElement).value)).toEqual(accepted)
  })

  it('filters visible palette components via the Design mode search input', async () => {
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: { components: [] } },
      global: { plugins: [vuetify] },
    })
    await flushPromises()

    const host = builderMock.mock.calls[0][0]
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

  it('ignores a valid draft that finishes loading after an invalid one', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    await flushPromises()
    await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
    const editor = wrapper.get('textarea')
    const stale = createBuilder({ components: [] })
    let finish!: (value: object) => void
    builderMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))

    await editor.setValue(JSON.stringify({ components: [{ type: 'textfield', key: 'a' }] }))
    await flushPromises()
    await editor.setValue('{ broken')
    expect(wrapper.emitted('update:busy')!.at(-1)).toEqual([false])
    finish(stale)
    await flushPromises()

    expect(wrapper.find('[data-testid="builder-json-error"]').exists()).toBe(true)
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
    expect(stale.destroy).toHaveBeenCalledTimes(1)
    expect(builders[0].destroy).not.toHaveBeenCalled()
  })

  it('skips queued JSON superseded by an invalid edit before work starts', async () => {
    const wrapper = mount(FormioBuilder, { props: { modelValue: { components: [] } } })
    await flushPromises()
    await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
    const editor = wrapper.get('textarea')
    void editor.setValue('{"components":[{"type":"number","key":"age"}]}')
    void editor.setValue('{')
    await flushPromises()
    expect(builderMock).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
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

  it('rejects JSON without a components array and surfaces load errors without corrupting schema', async () => {
    const initial = { components: [{ type: 'textfield', key: 'a', label: 'A' }] }
    const wrapper = mount(FormioBuilder, {
      props: { modelValue: initial },
      global: { plugins: [vuetify] },
    })
    await flushPromises()

    await wrapper.get('[data-testid="builder-mode-json"]').trigger('click')
    await flushPromises()
    const editor = wrapper.get('[data-testid="builder-json-editor"]')

    // Missing `components` array is rejected before loading or emitting anything.
    await editor.setValue(JSON.stringify({ title: 'No components' }))
    await flushPromises()
    expect(wrapper.get('[data-testid="builder-json-error"]').text()).toContain('components')
    expect(builderMock).toHaveBeenCalledTimes(1)

    // A design that Form.io rejects surfaces an error and is not emitted.
    builderMock.mockRejectedValueOnce(new Error('Form.io rejected schema'))
    await editor.setValue(JSON.stringify({ components: [{ type: 'bad' }] }))
    await flushPromises()
    expect(wrapper.get('[data-testid="builder-json-error"]').text()).toContain(
      'Form.io rejected schema',
    )
    expect(wrapper.emitted('update:modelValue')).toBeFalsy()
    expect(wrapper.emitted('update:busy')!.at(-1)).toEqual([false])
    expect(builders[0].destroy).not.toHaveBeenCalled()
  })
})
