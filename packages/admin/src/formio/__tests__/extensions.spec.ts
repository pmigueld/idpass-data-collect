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

import { afterEach, describe, expect, it } from 'vitest'
import { Formio } from '@formio/js'
import {
  buildFormioBuilderOptions,
  clearOptionSources,
  getOptionSourceValues,
  registerCustomValidators,
  registerOptionSource,
  registerScopedCustomValidators,
  registerScopedOptionSources,
  resetRegisteredCustomValidators,
  unregisterOptionSource,
  unregisterScopedCustomValidators,
  unregisterScopedOptionSources,
} from '../extensions'

describe('Form.io builder extensions', () => {
  afterEach(() => {
    clearOptionSources()
    resetRegisteredCustomValidators()
  })

  describe('buildFormioBuilderOptions', () => {
    it('returns an empty object when no palette config is provided', () => {
      expect(buildFormioBuilderOptions()).toEqual({})
      expect(buildFormioBuilderOptions({})).toEqual({})
    })

    it('disables default groups not listed in includeGroups', () => {
      const options = buildFormioBuilderOptions({
        palette: {
          includeGroups: ['basic', 'layout'],
        },
      })

      expect(options).toEqual({
        builder: {
          advanced: false,
          data: false,
          premium: false,
        },
      })
    })

    it('disables groups listed in excludeGroups', () => {
      const options = buildFormioBuilderOptions({
        palette: {
          excludeGroups: ['premium', 'data'],
        },
      })

      expect(options).toEqual({
        builder: {
          premium: false,
          data: false,
        },
      })
    })

    it('deep-clones custom groups and applies excludeComponents to active groups', () => {
      const customGroups = {
        identity: {
          title: 'Identity',
          weight: 5,
          components: {
            biometricCapture: { title: 'Bio' },
          },
        },
      }
      const options = buildFormioBuilderOptions({
        palette: {
          includeGroups: ['basic'],
          excludeComponents: ['password', 'textarea'],
          customGroups,
        },
      }) as { builder: Record<string, unknown> }

      expect(options).toEqual({
        builder: {
          advanced: false,
          layout: false,
          data: false,
          premium: false,
          basic: {
            components: {
              password: false,
              textarea: false,
            },
          },
          identity: {
            title: 'Identity',
            weight: 5,
            components: {
              biometricCapture: { title: 'Bio' },
              password: false,
              textarea: false,
            },
          },
        },
      })

      // Mutating the output must not mutate the caller's customGroups object.
      const identity = options.builder.identity as { components: Record<string, unknown> }
      ;(identity.components.biometricCapture as { title: string }).title = 'Changed'
      expect(customGroups.identity.components.biometricCapture.title).toBe('Bio')
    })

    it('disables known components not listed in includeComponents', () => {
      const options = buildFormioBuilderOptions(
        {
          palette: {
            includeGroups: ['basic'],
            includeComponents: ['textfield', 'number'],
          },
        },
        ['textfield', 'number', 'textarea', 'email'],
      )

      expect(options).toEqual({
        builder: {
          advanced: false,
          layout: false,
          data: false,
          premium: false,
          basic: {
            components: {
              textarea: false,
              email: false,
            },
          },
        },
      })
    })
  })

  describe('registerCustomValidators (real @formio/js v5 pipeline)', () => {
    it('runs custom validators via Formio.createForm/checkValidity, preserves built-ins, and is idempotent', async () => {
      registerCustomValidators({
        // Attempt to clobber built-in `required` — must be ignored.
        required: {
          message: 'Clobbered required',
          check: () => true,
        },
        nationalId: {
          message: 'Must start with ID-',
          check: (value) => typeof value === 'string' && value.startsWith('ID-'),
        },
      })
      // Register again idempotently — must not double-wrap or duplicate errors.
      registerCustomValidators({
        nationalId: {
          message: 'Must start with ID-',
          check: (value) => typeof value === 'string' && value.startsWith('ID-'),
        },
      })

      const host = document.createElement('div')
      document.body.appendChild(host)
      const form = await Formio.createForm(host, {
        components: [
          {
            type: 'textfield',
            key: 'nid',
            label: 'National ID',
            input: true,
            validate: {
              required: true,
              nationalId: true,
            },
          },
        ],
      })

      try {
        // Empty value fails built-in `required` (proving it was not clobbered)
        // and also fails `nationalId`.
        await form.setSubmission({ data: { nid: '' } })
        expect(form.checkValidity(null, true)).toBe(false)

        // Non-empty invalid prefix fails `nationalId` with a single error.
        await form.setSubmission({ data: { nid: 'BAD-123' } })
        expect(form.checkValidity(null, true)).toBe(false)
        const nidComp = form.getComponent('nid')
        const customErrors = nidComp.errors.filter(
          (e: { ruleName?: string; message?: string }) =>
            e.ruleName === 'nationalId' || e.message === 'Must start with ID-',
        )
        expect(customErrors).toHaveLength(1)

        // Valid prefix passes both `required` and `nationalId`.
        await form.setSubmission({ data: { nid: 'ID-12345' } })
        expect(form.checkValidity(null, true)).toBe(true)
      } finally {
        await form.destroy()
        host.remove()
      }
    })

    it('skips custom validators on conditionally hidden fields and readOnly forms', async () => {
      registerCustomValidators({
        nationalId: {
          message: 'Must start with ID-',
          check: (value) => typeof value === 'string' && value.startsWith('ID-'),
        },
      })

      const hostHidden = document.createElement('div')
      document.body.appendChild(hostHidden)
      const hiddenForm = await Formio.createForm(hostHidden, {
        components: [
          {
            type: 'textfield',
            key: 'nid',
            label: 'National ID',
            input: true,
            customConditional: 'show = false;',
            validate: { nationalId: true },
          },
        ],
      })

      const hostReadOnly = document.createElement('div')
      document.body.appendChild(hostReadOnly)
      const readOnlyForm = await Formio.createForm(
        hostReadOnly,
        {
          components: [
            {
              type: 'textfield',
              key: 'nid',
              label: 'National ID',
              input: true,
              validate: { nationalId: true },
            },
          ],
        },
        { readOnly: true },
      )

      try {
        await hiddenForm.setSubmission({ data: { nid: 'BAD' } })
        expect(hiddenForm.checkValidity(null, true)).toBe(true)

        await readOnlyForm.setSubmission({ data: { nid: 'BAD' } })
        expect(readOnlyForm.checkValidity(null, true)).toBe(true)
      } finally {
        await hiddenForm.destroy()
        await readOnlyForm.destroy()
        hostHidden.remove()
        hostReadOnly.remove()
      }
    })

    it('isolates scoped custom validators and option sources across concurrent scopes', () => {
      registerScopedOptionSources('scope-1', {
        programs: () => [{ label: 'One', value: '1' }],
      })
      registerScopedOptionSources('scope-2', {
        programs: () => [{ label: 'Two', value: '2' }],
      })
      expect(getOptionSourceValues('programs', 'scope-2')).toEqual([{ label: 'Two', value: '2' }])
      expect(getOptionSourceValues('programs', 'scope-1')).toEqual([{ label: 'One', value: '1' }])
      expect(getOptionSourceValues('programs')).toEqual([])

      unregisterScopedOptionSources('scope-2')
      expect(getOptionSourceValues('programs', 'scope-1')).toEqual([{ label: 'One', value: '1' }])
      expect(getOptionSourceValues('programs', 'scope-2')).toEqual([])

      unregisterScopedOptionSources('scope-1')
      expect(getOptionSourceValues('programs')).toEqual([])

      registerScopedCustomValidators('scope-1', {
        onlyScopeOne: { message: 'bad', check: () => false },
      })
      unregisterScopedCustomValidators('scope-1')
    })
  })

  describe('option source registry', () => {
    it('registers, returns defensive copies of live values, and unregisters option sources', () => {
      const items = [{ label: 'Program A', value: 'prog-a' }]
      registerOptionSource('programs', () => items)

      const first = getOptionSourceValues('programs')
      expect(first).toEqual([{ label: 'Program A', value: 'prog-a' }])
      first[0].label = 'Mutated'
      expect(items[0].label).toBe('Program A')

      unregisterOptionSource('programs')
      expect(getOptionSourceValues('programs')).toEqual([])
      expect(getOptionSourceValues('unknown')).toEqual([])
    })
  })
})
