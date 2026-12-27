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

import { describe, expect, it } from 'vitest'
import { ensureSubmitButton } from '../submitButton'

const name = { type: 'textfield', key: 'name' }
const added = { type: 'button', key: 'submit', label: 'Submit', action: 'submit' }

describe('ensureSubmitButton', () => {
  it.each([
    ['an ordinary form', { display: 'form', components: [name] }],
    ['a form that was exported with an _id', { _id: '1', components: [name] }],
    [
      'a form whose only button does something else',
      { components: [name, { type: 'button', key: 'clear', action: 'reset' }] },
    ],
    [
      'a form whose only submit button belongs to a nested form',
      { components: [{ type: 'form', key: 'child', components: [added] }] },
    ],
  ])('adds one button at the end of %s, only once', (_case, schema) => {
    const original = structuredClone(schema)
    const result = ensureSubmitButton(schema)
    expect(result.components.slice(0, -1)).toEqual(schema.components)
    expect(result.components.at(-1)).toMatchObject(added)
    expect(ensureSubmitButton(result)).toEqual(result)
    expect(schema).toEqual(original)
  })

  it('gives a new design a button', () => {
    expect(ensureSubmitButton({})).toMatchObject({ components: [added] })
  })

  it.each([
    ['at the top level', [added]],
    ['with the default action', [{ type: 'button', key: 'send' }]],
    ['in a panel', [{ type: 'panel', components: [added] }]],
    [
      'in columns',
      [{ type: 'columns', columns: [{ components: [name] }, { components: [added] }] }],
    ],
    ['in a table', [{ type: 'table', rows: [[{ components: [] }, { components: [added] }]] }]],
    ['in tabs', [{ type: 'tabs', components: [{ key: 'tab', components: [added] }] }]],
  ])('keeps an existing submit button %s', (_case, components) => {
    expect(ensureSubmitButton({ components })).toEqual({ components })
  })

  it('leaves wizards alone, because they bring their own buttons', () => {
    const wizard = { display: 'wizard', components: [{ type: 'panel', components: [name] }] }
    expect(ensureSubmitButton(wizard)).toEqual(wizard)
  })

  it('does not reuse the key of another field', () => {
    const { components } = ensureSubmitButton({ components: [{ ...name, key: 'submit' }] })
    expect(components.at(-1)).toMatchObject({ key: 'submit2' })
  })
})
