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
import {
  buildFormioBuilderOptions,
  clearOptionSources,
  getOptionSourceValues,
  registerCustomValidators,
  registerOptionSource,
  resetRegisteredCustomValidators,
  unregisterOptionSource,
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

    it('includes custom groups and applies excludeComponents to active groups', () => {
      const options = buildFormioBuilderOptions({
        palette: {
          includeGroups: ['basic'],
          excludeComponents: ['password', 'textarea'],
          customGroups: {
            identity: {
              title: 'Identity',
              weight: 5,
              components: {
                biometricCapture: true,
              },
            },
          },
        },
      })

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
              biometricCapture: true,
              password: false,
              textarea: false,
            },
          },
        },
      })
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

  describe('registerCustomValidators', () => {
    it('registers custom validators idempotently without clobbering built-ins', () => {
      const builtInRequired = { key: 'validate.required', check: () => true }
      const fakeFormio = {
        Validator: {
          validators: {
            required: builtInRequired,
          } as Record<string, unknown>,
        },
      }

      registerCustomValidators(
        {
          required: {
            message: 'Should not overwrite built-in',
            check: () => false,
          },
          nationalId: {
            message: 'Invalid national ID',
            check: (value) => typeof value === 'string' && value.startsWith('ID-'),
          },
        },
        fakeFormio,
      )

      // Built-in rule is untouched.
      expect(fakeFormio.Validator.validators.required).toBe(builtInRequired)

      // Custom rule is registered and callable.
      const nationalId = fakeFormio.Validator.validators.nationalId as {
        key: string
        message: (component: unknown) => string
        check: (component: unknown, setting: unknown, value: unknown) => boolean
      }
      expect(nationalId.key).toBe('validate.nationalId')
      expect(nationalId.message('field')).toBe('Invalid national ID')
      expect(nationalId.check({}, true, 'ID-123')).toBe(true)
      expect(nationalId.check({}, true, 'BAD')).toBe(false)

      // Re-registering the same custom validator updates it cleanly.
      registerCustomValidators(
        {
          nationalId: {
            message: 'Updated message',
            check: (value) => value === 'ID-999',
          },
        },
        fakeFormio,
      )

      const updated = fakeFormio.Validator.validators.nationalId as {
        message: (component: unknown) => string
        check: (component: unknown, setting: unknown, value: unknown) => boolean
      }
      expect(updated.message('field')).toBe('Updated message')
      expect(updated.check({}, true, 'ID-999')).toBe(true)
    })
  })

  describe('option source registry', () => {
    it('registers, reads live values, and unregisters option sources', () => {
      let items = [{ label: 'Program A', value: 'prog-a' }]
      registerOptionSource('programs', () => items)

      expect(getOptionSourceValues('programs')).toEqual([{ label: 'Program A', value: 'prog-a' }])

      items = [
        { label: 'Program A', value: 'prog-a' },
        { label: 'Program B', value: 'prog-b' },
      ]
      expect(getOptionSourceValues('programs')).toEqual(items)

      unregisterOptionSource('programs')
      expect(getOptionSourceValues('programs')).toEqual([])
      expect(getOptionSourceValues('unknown')).toEqual([])
    })
  })
})
