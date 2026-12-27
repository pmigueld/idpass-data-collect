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

describe('entitySummary', () => {
  it('formats camelCase, snake_case, and kebab-case keys into readable labels', () => {
    expect(formatFieldLabel('first_name')).toBe('First Name')
    expect(formatFieldLabel('dateOfBirth')).toBe('Date Of Birth')
    expect(formatFieldLabel('national-id')).toBe('National Id')
  })

  it('skips internal, sync/CR, and sensitive keys plus empty values', () => {
    const fields = extractEntitySummaryFields({
      _displayName: 'Jane Doe',
      _injiVerifications: { name: { vcDigest: 'abc' } },
      parentGuid: 'parent-1',
      entityName: 'individual',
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
      tags: ['priority', 'rural'],
      emptyObj: {},
      emptyNestedObj: { inner: { blank: '' } },
    })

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
    const fields = extractEntitySummaryFields({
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
      address: { city: 'Manila', postalCode: '1000' },
    })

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
    const formio = {
      components: [
        { key: 'village', type: 'textfield', input: true },
        { key: 'phone', type: 'phoneNumber', input: true, inputMask: '(999) 999-9999' },
        { key: 'phrase', type: 'password', input: true },
        { key: 'answer', type: 'textfield', input: true, inputType: 'password' },
        { key: 'reference', type: 'textfield', input: true, protected: true },
        { key: 'memo', type: 'textarea', input: true, mask: true },
        { key: 'caseCode', type: 'hidden', input: true },
        { key: 'score', type: 'number', input: true, hidden: true },
      ],
    }

    const fields = extractEntitySummaryFields(
      {
        village: 'San Isidro',
        phone: '(555) 010-0000',
        phrase: 'a',
        answer: 'b',
        reference: 'c',
        memo: 'd',
        caseCode: 'e',
        score: 5,
      },
      [formio],
    )

    expect(fields.map(({ key }) => key)).toEqual(['village', 'phone'])
  })

  it('respects field visibility inside nested layout and data components', () => {
    const restricted = (key: string) => ({ key, type: 'textfield', input: true, protected: true })
    const visible = (key: string) => ({ key, type: 'textfield', input: true })
    const formio = {
      components: [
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
      ],
    }

    const fields = extractEntitySummaryFields(
      {
        inColumn: 'a',
        district: 'North',
        inTable: 'b',
        inTab: 'c',
        inHiddenPanel: 'd',
        contact: { street: 'Main', note: 'e' },
        review: { note: 'f' },
        members: [{ name: 'Ana', note: 'g' }, { note: 'h' }],
        details: { note: 'i' },
        note: 'Outside the containers',
      },
      [formio],
    )

    expect(fields.map(({ key, value }) => [key, value])).toEqual([
      ['district', 'North'],
      ['contact', '1 field'],
      ['members', '1 item'],
      ['note', 'Outside the containers'],
    ])
  })

  it('combines visibility from several form definitions and ignores missing ones', () => {
    const definition = (key: string) => ({
      components: [{ key, type: 'textfield', input: true, protected: true }],
    })

    expect(
      extractEntitySummaryFields({ first: 'a', second: 'b', third: 'c' }, [
        definition('first'),
        undefined,
        {},
        definition('second'),
      ]),
    ).toEqual([{ key: 'third', label: 'Third', value: 'c' }])
  })

  it('returns empty array for undefined input', () => {
    expect(extractEntitySummaryFields(undefined)).toEqual([])
  })
})
