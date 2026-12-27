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

import { describe, it, expect } from 'vitest'
import { extractEntitySummaryFields, formatFieldLabel } from '../entitySummary'

type Component = Record<string, unknown>

const field = (key: string, options: Component = {}): Component => ({
  key,
  type: 'textfield',
  input: true,
  ...options,
})

const form = (name: string, components: Component[], entityType?: string) => ({
  name,
  entityType,
  formio: { components },
})

const save = (type: string, entityName: string | undefined, data: Record<string, unknown>) => ({
  type,
  data: { ...data, entityName },
})

type Save = ReturnType<typeof save>

/** Applies the saves in order, as the entity store does, and summarizes the result. */
const summarize = (
  forms: Array<{ name: string; entityType?: string; formio?: unknown }>,
  saves: Save[],
  openedAs = 'person',
) => {
  const data = Object.assign({}, ...saves.map((entry) => entry.data))
  const events = saves.map((entry, index) => ({
    ...entry,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  }))
  return extractEntitySummaryFields(data, { forms, openedAs, events })
}

const summarizeOne = (components: Component[], data: Record<string, unknown>) =>
  summarize([form('person', components)], [save('create-individual', 'person', data)])

const keysOf = (fields: Array<{ key: string }>) => fields.map(({ key }) => key)

describe('entitySummary', () => {
  it('formats camelCase, snake_case, and kebab-case keys into readable labels', () => {
    expect(formatFieldLabel('first_name')).toBe('First Name')
    expect(formatFieldLabel('dateOfBirth')).toBe('Date Of Birth')
    expect(formatFieldLabel('national-id')).toBe('National Id')
  })

  it('skips internal, sync/CR, and sensitive keys plus empty values of declared fields', () => {
    const data = {
      _displayName: 'Jane Doe',
      _injiVerifications: { name: { vcDigest: 'abc' } },
      parentGuid: 'parent-1',
      claim169_verifiedBy: 'did:example:issuer',
      pendingProgramEnrolments: [{ programId: 1 }],
      enrolledPrograms: [],
      rejectedPrograms: [],
      sync_status: 'synced',
      changeRequest: { id: 'cr-1' },
      changeRequests: [{ id: 'cr-1' }],
      userPassword: 'secret',
      authToken: 'tok-123',
      biometricData: { template: 'abc' },
      pin: '1234',
      userPin: '5678',
      user_pin: '9012',
      pinCode: '3456',
      pin_code: '7890',
      card_pin: '1111',
      PIN: '2222',
      userPINCode: '3333',
      PINCode: '4444',
      PINcode: '5555',
      cardPIN2: '6666',
      shipping: 'Express',
      opinion: 'Positive',
      SHIPPINGCode: 'EXP',
      submit: true,
      fullName: 'Jane Doe',
      age: 34,
      isHead: true,
      hasDisability: false,
      emptyString: '   ',
      nullVal: null,
      undefVal: undefined,
      emptyArr: [],
      tags: ['priority', null, 'rural'],
    }
    const fields = summarizeOne(
      Object.keys(data).map((key) => field(key)),
      data,
    )

    expect(fields).toEqual([
      { key: 'shipping', label: 'Shipping', value: 'Express' },
      { key: 'opinion', label: 'Opinion', value: 'Positive' },
      { key: 'SHIPPINGCode', label: 'SHIPPINGCode', value: 'EXP' },
      { key: 'fullName', label: 'Full Name', value: 'Jane Doe' },
      { key: 'age', label: 'Age', value: '34' },
      { key: 'isHead', label: 'Is Head', value: 'Yes' },
      { key: 'hasDisability', label: 'Has Disability', value: 'No' },
      { key: 'tags', label: 'Tags', value: 'priority, rural' },
    ])
  })

  it('skips base64 data URIs (including parameterized) and raw or line-wrapped base64 blobs, caps long strings, formats Dates, and summarizes nested structures', () => {
    const longNotes = 'A'.repeat(150)
    const rawBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const data = {
      photo: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA',
      signature: 'data:image/png;charset=utf-8;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA',
      rawBlob: rawBase64,
      wrappedBlob: rawBase64.match(/.{1,76}/g)?.join('\r\n'),
      wrappedDataUri: `data:image/png;base64,${rawBase64.match(/.{1,64}/g)?.join('\n')}`,
      notes: longNotes,
      directions: 'Past the market\nSecond house on the left',
      birthDate: new Date('1995-04-12T00:00:00.000Z'),
      invalidDate: new Date('not-a-date'),
      dependents: [{ name: 'Child 1' }, { name: 'Child 2' }],
      emptyDependents: [{ name: '' }, {}],
      emptyGroup: { blank: '' },
      address: { city: 'Manila', postalCode: '1000' },
    }
    const groups: Record<string, Component> = {
      dependents: { type: 'editgrid', components: [field('name')] },
      emptyDependents: { type: 'datagrid', components: [field('name')] },
      emptyGroup: { type: 'container', components: [field('blank')] },
      address: { type: 'container', components: [field('city'), field('postalCode')] },
    }
    const fields = summarizeOne(
      Object.keys(data).map((key) => field(key, groups[key])),
      data,
    )

    expect(fields).toEqual([
      { key: 'notes', label: 'Notes', value: `${'A'.repeat(119)}…` },
      {
        key: 'directions',
        label: 'Directions',
        value: 'Past the market\nSecond house on the left',
      },
      { key: 'birthDate', label: 'Birth Date', value: '1995-04-12' },
      { key: 'dependents', label: 'Dependents', value: '2 items' },
      { key: 'address', label: 'Address', value: '2 fields' },
    ])
  })

  it('respects form field visibility from component metadata', () => {
    const components = [
      { key: 'village', type: 'textfield', input: true },
      { key: 'phone', type: 'phoneNumber', input: true, inputMask: '(999) 999-9999' },
      { key: 'phrase', type: 'password', input: true },
      { key: 'answer', type: 'textfield', input: true, inputType: 'password' },
      { key: 'reference', type: 'textfield', input: true, protected: true },
      { key: 'memo', type: 'textarea', input: true, mask: true },
      { key: 'caseCode', type: 'hidden', input: true },
      { key: 'score', type: 'number', input: true, hidden: true },
      { key: 'thumb', type: 'biometricCapture', input: true },
    ]

    const fields = summarizeOne(components, {
      village: 'San Isidro',
      phone: '(555) 010-0000',
      phrase: 'a',
      answer: 'b',
      reference: 'c',
      memo: 'd',
      caseCode: 'e',
      score: 5,
      thumb: 'f',
    })

    expect(keysOf(fields)).toEqual(['village', 'phone'])
  })

  it('respects field visibility inside nested layout and data components', () => {
    const restricted = (key: string) => ({ key, type: 'textfield', input: true, protected: true })
    const visible = (key: string) => ({ key, type: 'textfield', input: true })
    const components = [
      {
        key: 'panel',
        type: 'panel',
        input: false,
        components: [
          {
            key: 'columns',
            type: 'columns',
            input: false,
            columns: [
              { components: [restricted('inColumn'), visible('district')] },
              {
                components: [
                  {
                    key: 'table',
                    type: 'table',
                    input: false,
                    rows: [[{ components: [restricted('inTable')] }]],
                  },
                ],
              },
            ],
          },
          {
            key: 'tabs',
            type: 'tabs',
            input: false,
            components: [{ key: 'tab1', label: 'Tab 1', components: [restricted('inTab')] }],
          },
        ],
      },
      {
        key: 'hiddenPanel',
        type: 'panel',
        input: false,
        hidden: true,
        components: [visible('inHiddenPanel')],
      },
      {
        key: 'contact',
        type: 'container',
        input: true,
        components: [visible('street'), restricted('note')],
      },
      { key: 'review', type: 'container', input: true, components: [restricted('note')] },
      {
        key: 'members',
        type: 'editgrid',
        input: true,
        components: [visible('name'), restricted('note')],
      },
      restricted('details.note'),
      visible('details.town'),
      visible('note'),
    ]

    const fields = summarizeOne(components, {
      inColumn: 'a',
      district: 'North',
      inTable: 'b',
      inTab: 'c',
      inHiddenPanel: 'd',
      contact: { street: 'Main', note: 'e' },
      review: { note: 'f' },
      members: [{ name: 'Ana', note: 'g' }, { note: 'h' }],
      details: { note: 'i', town: 'Sur' },
      note: 'Outside the containers',
    })

    expect(fields.map(({ key, value }) => [key, value])).toEqual([
      ['district', 'North'],
      ['contact', '1 field'],
      ['members', '1 item'],
      ['details', '1 field'],
      ['note', 'Outside the containers'],
    ])
  })

  it('lists only the values a form definition declares, at every level', () => {
    const components = [
      field('village'),
      { key: 'contact', type: 'container', input: true, components: [field('street')] },
      { key: 'members', type: 'editgrid', input: true, components: [field('name')] },
      {
        key: 'needs',
        type: 'selectboxes',
        input: true,
        values: [{ label: 'Food', value: 'food' }],
      },
      { key: 'visits', type: 'survey', input: true, questions: [{ label: 'Q', value: 'first' }] },
      field('reshaped'),
      { key: 'flattened', type: 'container', input: true, components: [field('part')] },
    ]

    const fields = summarizeOne(components, {
      village: 'San Isidro',
      earlier: 'a',
      contact: { street: 'Main', earlier: 'b' },
      members: [{ name: 'Ana', earlier: 'c' }, { earlier: 'd' }],
      earlierMembers: [{ name: 'Ben' }],
      needs: { food: true, earlier: true },
      visits: { first: 'yes', earlier: 'no' },
      reshaped: { part: 'e' },
      flattened: 'f',
    })

    expect(fields.map(({ key, value }) => [key, value])).toEqual([
      ['village', 'San Isidro'],
      ['contact', '1 field'],
      ['members', '1 item'],
      ['needs', '1 field'],
      ['visits', '1 field'],
    ])
  })

  it('returns nothing when a form of the record cannot be resolved', () => {
    const person = form('person', [field('village')])
    const data = { village: 'San Isidro' }
    const created = save('create-individual', 'person', data)

    expect(keysOf(summarize([person], [created]))).toEqual(['village'])
    expect(summarize([person], [created], 'missing')).toEqual([])
    expect(summarize([{ name: 'person', formio: undefined as never }], [created])).toEqual([])
    expect(summarize([person], [save('create-individual', 'missing', data)])).toEqual([])
    expect(summarize([person], [save('create-individual', undefined, data)])).toEqual([])
    expect(summarize([person], [save('update-individual', 'person', data)])).toEqual([])
    expect(summarize([person], [])).toEqual([])
  })

  it('uses the first saving form after program changes', () => {
    const forms = [form('person', [field('name')]), form('review', [field('name'), field('memo')])]
    const saves = [
      save('create-individual', 'person', { name: 'Ana' }),
      save('update-individual', 'visit', { memo: 'sample' }),
      save('update-individual', 'review', { name: 'Ana Reyes', memo: 'sample' }),
    ]
    expect(keysOf(summarize(forms, saves, 'review'))).toEqual(['name'])
  })

  it('keeps the visibility set by every form that saved the record', () => {
    const person = form('person', [field('name'), field('village'), field('memo', { mask: true })])
    const visit = form('visit', [field('name'), field('memo'), field('occupation')])
    const saves = [
      save('create-individual', 'person', { name: 'Ana', village: 'San Isidro', memo: 'a' }),
      save('update-individual', 'visit', {
        name: 'Ana R.',
        village: 'San Isidro',
        memo: 'a',
        occupation: 'Farmer',
      }),
      save('update-individual', 'visit', { name: 'Ana Reyes', memo: 'b' }),
    ]

    for (const count of [2, 3]) {
      const fields = summarize([person, visit], saves.slice(0, count), 'visit')
      expect(keysOf(fields)).toEqual(['name', 'village', 'occupation'])
    }
  })

  it('takes a value from the form that first saved it', () => {
    const person = form('person', [field('name')])
    const visit = form('visit', [field('name'), field('memo')])
    const saves = [
      save('create-individual', 'person', { name: 'Ana', memo: 'a' }),
      save('update-individual', 'visit', { name: 'Ana', memo: 'a' }),
    ]

    expect(keysOf(summarize([person, visit], saves, 'visit'))).toEqual(['name'])
    expect(keysOf(summarize([person, visit], [...saves].reverse(), 'visit'))).toEqual(['name'])
  })

  describe('conditional fields', () => {
    const whenYes = { conditional: { show: true, when: 'employed', eq: 'yes' } }
    const operator = (name: string) => ({
      conditional: {
        show: true,
        conjunction: 'all',
        conditions: [{ component: 'employed', operator: name, value: 'yes' }],
      },
    })
    const shownFor = (components: Component[], data: Record<string, unknown>) =>
      keysOf(summarizeOne([field('employed'), ...components], data))

    it.each([
      ['show when equal', whenYes, true, false],
      ['hide when equal', { conditional: { ...whenYes.conditional, show: false } }, false, true],
      ['string flag', { conditional: { ...whenYes.conditional, show: 'true' } }, true, false],
      ['equality list', operator('isEqual'), true, false],
      ['inequality list', operator('isNotEqual'), false, true],
    ])('follows the saved data for %s', (_name, options, onYes, onNo) => {
      const components = [field('occupation', options)]
      const expected = (shown: boolean) => (shown ? ['employed', 'occupation'] : ['employed'])

      expect(shownFor(components, { employed: 'yes', occupation: 'a' })).toEqual(expected(onYes))
      expect(shownFor(components, { employed: 'no', occupation: 'a' })).toEqual(expected(onNo))
    })

    it('follows the condition of a surrounding component', () => {
      const components = [
        { key: 'work', type: 'panel', input: false, ...whenYes, components: [field('occupation')] },
        { key: 'job', type: 'container', input: true, ...whenYes, components: [field('title')] },
      ]
      const data = { occupation: 'Farmer', job: { title: 'Lead' } }

      expect(shownFor(components, { employed: 'yes', ...data })).toEqual([
        'employed',
        'occupation',
        'job',
      ])
      expect(shownFor(components, { employed: 'no', ...data })).toEqual(['employed'])
    })

    it('follows the condition of the controlling field', () => {
      const components = [
        field('kind', whenYes),
        field('crop', { conditional: { show: true, when: 'kind', eq: 'farm' } }),
      ]
      const data = { kind: 'farm', crop: 'Rice' }

      expect(shownFor(components, { employed: 'yes', ...data })).toEqual([
        'employed',
        'kind',
        'crop',
      ])
      expect(shownFor(components, { employed: 'no', ...data })).toEqual(['employed'])
    })

    it('resolves a controlling field inside a container by its key', () => {
      const components = [
        { key: 'status', type: 'container', input: true, components: [field('employed')] },
        field('occupation', whenYes),
      ]
      const shown = (employed: string) =>
        keysOf(summarizeOne(components, { status: { employed }, occupation: 'Farmer' }))

      expect(shown('yes')).toEqual(['status', 'occupation'])
      expect(shown('no')).toEqual(['status'])
    })

    it.each([
      ['custom condition', { customConditional: 'show = true' }],
      ['JSON condition', { conditional: { json: { '==': [1, 1] } } }],
      ['logic', { logic: [{ name: 'a', trigger: {}, actions: [] }] }],
      ['other operator', operator('startsWith')],
      ['unknown controlling field', { conditional: { show: false, when: 'gone', eq: 'x' } }],
      ['own value', { conditional: { show: true, when: 'occupation', eq: 'a' } }],
    ])('leaves out a field that depends on: %s', (_name, options) => {
      expect(
        shownFor([field('occupation', options)], { employed: 'yes', occupation: 'a' }),
      ).toEqual(['employed'])
    })

    it('leaves conditional fields out of row counts', () => {
      const rows = {
        key: 'members',
        type: 'editgrid',
        input: true,
        components: [field('name'), field('note', whenYes)],
      }

      const fields = summarizeOne([field('employed'), rows], {
        employed: 'yes',
        members: [{ name: 'Ana', note: 'a' }, { note: 'b' }],
      })
      expect(fields.map(({ value }) => value)).toEqual(['yes', '1 item'])
    })

    it('ignores an unset condition', () => {
      const unset = { conditional: { show: null, when: null, eq: '', json: '' }, logic: [] }
      expect(shownFor([field('occupation', unset)], { occupation: 'a' })).toEqual(['occupation'])
    })
  })

  describe('entity type names', () => {
    const farmer = form(
      'farmer',
      [field('name'), field('village'), field('secret', { mask: true })],
      'individual',
    )
    const member = form('member', [field('name')], 'individual')
    const values = { name: 'Ana', village: 'San Isidro', secret: 'hidden' }

    it('keeps a record created here after an update names the entity type', () => {
      const created = save('create-individual', 'farmer', values)
      const updated = save('update-individual', 'individual', values)
      expect(keysOf(summarize([farmer], [created, updated], 'farmer'))).toEqual(['name', 'village'])
    })

    it('shows a pulled record when one form has that entity type', () => {
      const pulled = save('create-individual', 'individual', values)
      expect(keysOf(summarize([farmer], [pulled], 'farmer'))).toEqual(['name', 'village'])
    })

    it('shows nothing for a pulled record when the entity type is not unique', () => {
      const pulled = save('create-individual', 'individual', values)
      expect(summarize([farmer, member], [pulled], 'farmer')).toEqual([])
      expect(summarize([farmer, member], [pulled], 'member')).toEqual([])
      expect(summarize([form('person', [field('name')])], [pulled], 'person')).toEqual([])
    })

    it('keeps fields saved by a resolved form when a later event names an unknown form', () => {
      const person = form('person', [field('village')])
      const data = { village: 'San Isidro' }
      const created = save('create-individual', 'person', data)
      expect(
        keysOf(summarize([person], [created, save('update-individual', 'missing', data)])),
      ).toEqual(['village'])
    })

    it('does not let an unresolved type name hide fields the creating form saved', () => {
      const created = save('create-individual', 'farmer', values)
      const updated = save('update-individual', 'individual', { ...values, extra: 'later' })
      expect(keysOf(summarize([farmer, member], [created, updated], 'farmer'))).toEqual([
        'name',
        'village',
      ])
    })

    it('does not treat another configured name as an entity type', () => {
      const home = form('home', [field('name')], 'group')
      const pulled = save('create-group', 'household', { name: 'Ana' })
      expect(summarize([home], [pulled], 'home')).toEqual([])
    })

    it('prefers a form of that name over the entity type', () => {
      const named = form('individual', [field('code')])
      const pulled = save('create-individual', 'individual', { name: 'Ana', code: '1' })
      expect(keysOf(summarize([named, farmer], [pulled], 'individual'))).toEqual(['code'])
    })
  })

  it('decides a 20-question equality chain from the saved data without rechecking it', () => {
    const count = 20
    const components = Array.from({ length: count }, (_, index) =>
      field(
        `q${index}`,
        index === 0
          ? {}
          : {
              conditional: {
                show: true,
                conjunction: 'all',
                conditions: Array.from({ length: index }, (__, earlier) => ({
                  component: `q${earlier}`,
                  operator: 'isEqual',
                  value: 'yes',
                })),
              },
            },
      ),
    )
    const data = Object.fromEntries(components.map((component) => [component.key, 'yes']))
    const started = performance.now()
    const fields = summarizeOne(components, data)
    expect(performance.now() - started).toBeLessThan(200)
    expect(keysOf(fields)).toEqual(components.map((component) => component.key))

    const hidden = summarizeOne(components, { ...data, q0: 'no' })
    expect(keysOf(hidden)).toEqual(['q0'])
  })

  it('leaves out a field whose conditions lead back to it', () => {
    const components = [
      field('a', { conditional: { show: true, when: 'b', eq: 'yes' } }),
      field('b', { conditional: { show: true, when: 'a', eq: 'yes' } }),
    ]
    expect(keysOf(summarizeOne(components, { a: 'yes', b: 'yes' }))).toEqual([])
  })
  it('returns an empty array for undefined input', () => {
    expect(
      extractEntitySummaryFields(undefined, { forms: [], openedAs: 'person', events: [] }),
    ).toEqual([])
  })
})
