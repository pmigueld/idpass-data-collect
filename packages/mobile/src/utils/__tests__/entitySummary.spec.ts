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
      shipping: 'Express',
      opinion: 'Positive',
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
      { key: 'fullName', label: 'Full Name', value: 'Jane Doe' },
      { key: 'age', label: 'Age', value: '34' },
      { key: 'isHead', label: 'Is Head', value: 'Yes' },
      { key: 'hasDisability', label: 'Has Disability', value: 'No' },
      { key: 'tags', label: 'Tags', value: 'priority, rural' },
    ])
  })

  it('skips base64 data URIs (including parameterized) and raw base64 blobs, caps long strings, formats Dates, and summarizes nested structures', () => {
    const longNotes = 'A'.repeat(150)
    const rawBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const fields = extractEntitySummaryFields({
      photo: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA',
      signature: 'data:image/png;charset=utf-8;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA',
      rawBlob: rawBase64,
      notes: longNotes,
      birthDate: new Date('1995-04-12T00:00:00.000Z'),
      invalidDate: new Date('not-a-date'),
      dependents: [{ name: 'Child 1' }, { name: 'Child 2' }],
      emptyDependents: [{ name: '' }, {}],
      address: { city: 'Manila', postalCode: '1000' },
    })

    expect(fields).toEqual([
      { key: 'notes', label: 'Notes', value: `${'A'.repeat(119)}…` },
      { key: 'birthDate', label: 'Birth Date', value: '1995-04-12' },
      { key: 'dependents', label: 'Dependents', value: '2 items' },
      { key: 'address', label: 'Address', value: '2 fields' },
    ])
  })

  it('returns empty array for undefined input', () => {
    expect(extractEntitySummaryFields(undefined)).toEqual([])
  })
})
