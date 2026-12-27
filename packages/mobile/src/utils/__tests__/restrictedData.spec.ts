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
import cloneDeep from 'lodash/cloneDeep'
import {
  HIDDEN_VALUE,
  redactEntityData,
  redactEvent,
  redactSyncPayload,
} from '../entitySummary'

type Component = Record<string, unknown>

const field = (key: string, options: Component = {}): Component => ({
  key,
  type: 'textfield',
  input: true,
  ...options,
})

const form = (
  name: string,
  components: Component[],
  entityType?: string,
  version?: string,
) => ({
  name,
  entityType,
  version,
  formio: { components },
})

const event = (
  type: string,
  entityName: string | undefined,
  data: Record<string, unknown>,
  index = 0,
): {
  guid: string
  entityGuid: string
  type: string
  timestamp: string
  userId: string
  syncLevel: number
  formVersion?: string
  data: Record<string, unknown>
} => ({
  guid: `event-${index}`,
  entityGuid: 'record-1',
  type,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  userId: 'tester',
  syncLevel: 1,
  data: { ...data, entityName },
})

const record = (
  forms: Array<{ name: string; entityType?: string; formio?: unknown }>,
  saves: Array<{ type: string; entityName?: string; data: Record<string, unknown> }>,
  openedAs = 'person',
) => {
  const events = saves.map((save, index) =>
    event(save.type, save.entityName, save.data, index),
  )
  const data = Object.assign({}, ...events.map((entry) => entry.data))
  return {
    data,
    source: { forms, openedAs, events },
  }
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

describe('restricted data redaction', () => {
  it('hides each restricted field kind and keeps displayable values', () => {
    const components = [
      field('name'),
      field('phrase', { type: 'password' }),
      field('answer', { inputType: 'password' }),
      field('reference', { protected: true }),
      field('memo', { type: 'textarea', mask: true }),
      field('caseCode', { type: 'hidden' }),
      field('score', { type: 'number', hidden: true }),
      field('authToken'),
      field('pinCode'),
    ]
    const raw = {
      name: 'Ana Reyes',
      phrase: 'phrase-secret',
      answer: 'answer-secret',
      reference: 'reference-secret',
      memo: 'memo-secret',
      caseCode: 'case-secret',
      score: 42,
      authToken: 'token-secret',
      pinCode: '7777',
      entityName: 'person',
      sync_status: 'synced',
    }
    const { data, source } = record(
      [form('person', components)],
      [{ type: 'create-individual', entityName: 'person', data: raw }],
    )
    deepFreeze(data)
    deepFreeze(source.events)

    const redacted = redactEntityData(data, source)

    expect(redacted).toEqual({
      name: 'Ana Reyes',
      phrase: HIDDEN_VALUE,
      answer: HIDDEN_VALUE,
      reference: HIDDEN_VALUE,
      memo: HIDDEN_VALUE,
      caseCode: HIDDEN_VALUE,
      score: HIDDEN_VALUE,
      authToken: HIDDEN_VALUE,
      pinCode: HIDDEN_VALUE,
      entityName: 'person',
      sync_status: 'synced',
    })
    expect(redacted).not.toBe(data)
    expect(data.phrase).toBe('phrase-secret')
  })

  it('hides restricted fields in nested layouts, containers and repeated rows', () => {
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
              { components: [field('district'), field('inColumn', { protected: true })] },
              {
                components: [
                  {
                    key: 'table',
                    type: 'table',
                    input: false,
                    rows: [[{ components: [field('inTable', { mask: true })] }]],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        key: 'contact',
        type: 'container',
        input: true,
        components: [field('street'), field('note', { protected: true })],
      },
      {
        key: 'members',
        type: 'editgrid',
        input: true,
        components: [field('name'), field('note', { type: 'password' })],
      },
      {
        key: 'visits',
        type: 'datagrid',
        input: true,
        components: [field('place'), field('memo', { mask: true })],
      },
      {
        key: 'needs',
        type: 'selectboxes',
        input: true,
        values: [
          { label: 'Food', value: 'food' },
          { label: 'Cash', value: 'cash' },
        ],
      },
    ]
    const { data, source } = record(
      [form('person', components)],
      [
        {
          type: 'create-individual',
          entityName: 'person',
          data: {
            district: 'North',
            inColumn: 'column-secret',
            inTable: 'table-secret',
            contact: {
              street: 'Main',
              note: 'note-secret',
              extra: 'extra-secret',
            },
            members: [
              { name: 'Ana', note: 'member-secret-1', extra: 'member-extra-1' },
              { name: 'Ben', note: 'member-secret-2' },
            ],
            visits: [
              { place: 'Clinic', memo: 'visit-secret-1' },
              { place: 'School', memo: 'visit-secret-2' },
            ],
            needs: { food: true, cash: false, extra: true },
            entityName: 'person',
          },
        },
      ],
    )

    const redacted = redactEntityData(data, source)

    expect(redacted).toEqual({
      district: 'North',
      inColumn: HIDDEN_VALUE,
      inTable: HIDDEN_VALUE,
      contact: { street: 'Main', note: HIDDEN_VALUE, extra: HIDDEN_VALUE },
      members: [
        { name: 'Ana', note: HIDDEN_VALUE, extra: HIDDEN_VALUE },
        { name: 'Ben', note: HIDDEN_VALUE },
      ],
      visits: [
        { place: 'Clinic', memo: HIDDEN_VALUE },
        { place: 'School', memo: HIDDEN_VALUE },
      ],
      needs: { food: true, cash: false, extra: HIDDEN_VALUE },
      entityName: 'person',
    })
    expect(JSON.stringify(redacted)).not.toMatch(/secret/)
  })

  it('hides conditional fields and children when their condition hides them', () => {
    const components = [
      field('employed'),
      field('occupation', {
        conditional: { show: true, when: 'employed', eq: 'yes' },
      }),
      {
        key: 'workplace',
        type: 'container',
        input: true,
        conditional: { show: true, when: 'employed', eq: 'yes' },
        components: [field('title')],
      },
      field('custom', { customConditional: 'show = false' }),
    ]
    const raw = {
      employed: 'no',
      occupation: 'occupation-secret',
      workplace: { title: 'workplace-secret' },
      custom: 'custom-secret',
      entityName: 'person',
    }
    const { data, source } = record(
      [form('person', components)],
      [{ type: 'create-individual', entityName: 'person', data: raw }],
    )

    expect(redactEntityData(data, source)).toEqual({
      employed: 'no',
      occupation: HIDDEN_VALUE,
      workplace: HIDDEN_VALUE,
      custom: HIDDEN_VALUE,
      entityName: 'person',
    })

    const visibleData = { ...raw, employed: 'yes' }
    const visibleEvents = source.events.map((entry) => ({
      ...entry,
      data: { ...visibleData, entityName: 'person' },
    }))
    const visible = redactEntityData(visibleData, { ...source, events: visibleEvents })
    expect(visible).toEqual({
      employed: 'yes',
      occupation: 'occupation-secret',
      workplace: { title: 'workplace-secret' },
      custom: HIDDEN_VALUE,
      entityName: 'person',
    })
  })

  it('hides untraceable data and keeps known system fields', () => {
    const { data, source } = record(
      [form('person', [field('name')])],
      [
        {
          type: 'create-individual',
          entityName: 'person',
          data: {
            name: 'Ana',
            undeclared: 'undeclared-secret',
            extraObject: { nested: 'object-secret' },
            guid: 'record-1',
            entityName: 'person',
            parentGuid: 'parent-1',
            sync_status: 'synced',
          },
        },
      ],
    )

    expect(redactEntityData(data, source)).toEqual({
      name: 'Ana',
      undeclared: HIDDEN_VALUE,
      extraObject: HIDDEN_VALUE,
      guid: 'record-1',
      entityName: 'person',
      parentGuid: 'parent-1',
      sync_status: 'synced',
    })

    const unknownForm = redactEntityData(
      { name: 'Ana', entityName: 'missing', guid: 'record-1' },
      {
        forms: [form('person', [field('name')])],
        openedAs: 'person',
        events: [
          event('create-individual', 'missing', {
            name: 'Ana',
            entityName: 'missing',
          }),
        ],
      },
    )
    expect(unknownForm).toEqual({
      name: HIDDEN_VALUE,
      entityName: 'missing',
      guid: 'record-1',
    })
  })

  it('resolves an entity type only when one form matches', () => {
    const farmer = form(
      'farmer',
      [field('name'), field('secret', { mask: true })],
      'individual',
    )
    const pulled = event('create-individual', 'individual', {
      name: 'Ana',
      secret: 'secret-value',
      entityName: 'individual',
    })
    const single = redactEntityData(
      { name: 'Ana', secret: 'secret-value', entityName: 'individual' },
      {
        forms: [farmer],
        openedAs: 'farmer',
        events: [pulled],
      },
    )
    expect(single).toEqual({
      name: 'Ana',
      secret: HIDDEN_VALUE,
      entityName: 'individual',
    })

    const ambiguous = redactEntityData(
      { name: 'Ana', entityName: 'individual', guid: 'record-1' },
      {
        forms: [farmer, form('member', [field('name')], 'individual')],
        openedAs: 'farmer',
        events: [pulled],
      },
    )
    expect(ambiguous).toEqual({
      name: HIDDEN_VALUE,
      entityName: 'individual',
      guid: 'record-1',
    })
  })

  it('redacts every copy of the data in an event', () => {
    const components = [
      field('name'),
      field('phrase', { type: 'password' }),
      {
        key: 'members',
        type: 'editgrid',
        input: true,
        components: [field('name'), field('note', { mask: true })],
      },
    ]
    const rawData = {
      name: 'Ana',
      phrase: 'phrase-secret',
      members: [
        {
          name: 'Ana',
          note: 'member-secret',
          nestedEvent: { data: { phrase: 'nested-event-secret' } },
        },
      ],
      events: [{ type: 'update-individual', data: { phrase: 'history-secret' } }],
      changeHistory: [{ field: 'name', oldValue: 'Ana', newValue: 'change-secret' }],
      _displayName: 'Ana',
      entityName: 'person',
    }
    const created = event('create-individual', 'person', rawData)
    const source = {
      forms: [form('person', components)],
      openedAs: 'person',
      events: [created],
    }
    deepFreeze(rawData)
    deepFreeze(created)

    const redacted = redactEvent(created, source)

    expect(redacted).toEqual({
      guid: 'event-0',
      entityGuid: 'record-1',
      type: 'create-individual',
      timestamp: created.timestamp,
      userId: 'tester',
      syncLevel: 1,
      data: {
        name: 'Ana',
        phrase: HIDDEN_VALUE,
        members: [
          {
            name: 'Ana',
            note: HIDDEN_VALUE,
            nestedEvent: HIDDEN_VALUE,
          },
        ],
        events: HIDDEN_VALUE,
        changeHistory: HIDDEN_VALUE,
        _displayName: HIDDEN_VALUE,
        entityName: 'person',
      },
    })
    expect(JSON.stringify(redacted)).not.toMatch(/secret/)
    expect(created.data.phrase).toBe('phrase-secret')
    expect(created.data.members[0].nestedEvent.data.phrase).toBe('nested-event-secret')
  })

  it('redacts events and untraceable fields inside sync diagnostic payloads', () => {
    const created = event('create-individual', 'person', {
      name: 'Ana',
      phrase: 'payload-secret',
      entityName: 'person',
    })
    const payload = {
      configId: 'program-1',
      events: [created],
      response: { message: 'response-secret', data: { extra: 'extra-secret' } },
    }

    const redacted = redactSyncPayload(payload, [form('person', [field('name'), field('phrase', { type: 'password' })])]) as {
      configId: string
      events: Array<{ guid: string; data: Record<string, unknown> }>
      response: { message: string; data: { extra: string } }
    }

    expect(redacted.configId).toBe(HIDDEN_VALUE)
    expect(redacted.events[0].guid).toBe(created.guid)
    expect(redacted.events[0].data).toEqual({
      name: 'Ana',
      phrase: HIDDEN_VALUE,
      entityName: 'person',
    })
    expect(redacted.response).toEqual({
      message: HIDDEN_VALUE,
      data: { extra: HIDDEN_VALUE },
    })
    expect(JSON.stringify(redacted)).not.toMatch(/secret/)
    expect(created.data.phrase).toBe('payload-secret')
  })


  it('hides restricted, conditional and untraceable children under system-named containers', () => {
    const components = [
      field('name'),
      field('visible'),
      {
        key: 'status',
        type: 'container',
        input: true,
        components: [
          field('note', { type: 'password' }),
          field('memo', {
            mask: true,
            conditional: { show: true, when: 'visible', eq: 'yes' },
          }),
        ],
      },
    ]
    const rawData = {
      name: 'Ana',
      visible: 'no',
      status: {
        note: 'CONTAINER-PASSWORD-SECRET',
        memo: 'CONTAINER-CONDITIONAL-SECRET',
        extra: 'CONTAINER-EXTRA-SECRET',
      },
      entityName: 'person',
    }
    const created = event('create-individual', 'person', rawData)
    const source = {
      forms: [form('person', components)],
      openedAs: 'person',
      events: [created],
    }
    const expectedData = {
      name: 'Ana',
      visible: 'no',
      status: {
        note: HIDDEN_VALUE,
        memo: HIDDEN_VALUE,
        extra: HIDDEN_VALUE,
      },
      entityName: 'person',
    }

    expect(redactEntityData(rawData, source)).toEqual(expectedData)
    const redacted = redactEvent(created, source) as {
      data: Record<string, unknown>
      guid: string
    }
    expect(redacted.data).toEqual(expectedData)
    expect(redacted.guid).toBe(created.guid)
    expect(
      JSON.stringify(redactSyncPayload({ events: [created] }, [form('person', components)])),
    ).not.toMatch(/SECRET/)

    const eventWithObjectMetadata = {
      ...created,
      status: { note: 'EVENT-METADATA-OBJECT-SECRET' },
    }
    const redactedMetadata = redactEvent(eventWithObjectMetadata, source)
    expect(redactedMetadata.status).toBe(HIDDEN_VALUE)
    expect(JSON.stringify(redactedMetadata)).not.toContain('EVENT-METADATA-OBJECT-SECRET')
  })

  it('hides nested untraceable system keys in containers, rows and selectboxes', () => {
    const components = [
      field('name'),
      {
        key: 'contact',
        type: 'container',
        input: true,
        components: [field('street')],
      },
      {
        key: 'members',
        type: 'editgrid',
        input: true,
        components: [field('name')],
      },
      {
        key: 'needs',
        type: 'selectboxes',
        input: true,
        values: [{ label: 'Food', value: 'food' }],
      },
    ]
    const data = {
      name: 'Ana',
      contact: {
        street: 'Main',
        id: 'NESTED-ID-SECRET',
        status: 'NESTED-STATUS-SECRET',
        externalId: 'NESTED-EXT-SECRET',
      },
      members: [{ name: 'Ben', id: 'ROW-ID-SECRET', status: 'ROW-STATUS-SECRET' }],
      needs: { food: true, id: 'SELECT-ID-SECRET', type: 'SELECT-TYPE-SECRET' },
      status: { note: 'TOP-LEVEL-SYSTEM-OBJECT-SECRET' },
      entityName: 'person',
    }
    const { source } = record(
      [form('person', components)],
      [{ type: 'create-individual', entityName: 'person', data }],
    )

    const redacted = redactEntityData(data, source)

    expect(redacted).toEqual({
      name: 'Ana',
      contact: {
        street: 'Main',
        id: HIDDEN_VALUE,
        status: HIDDEN_VALUE,
        externalId: HIDDEN_VALUE,
      },
      members: [{ name: 'Ben', id: HIDDEN_VALUE, status: HIDDEN_VALUE }],
      needs: { food: true, id: HIDDEN_VALUE, type: HIDDEN_VALUE },
      status: HIDDEN_VALUE,
      entityName: 'person',
    })
    expect(JSON.stringify(redacted)).not.toMatch(/SECRET/)
  })

  it('redacts object values under system names in sync diagnostic payloads', () => {
    const created = event('create-individual', 'person', {
      name: 'Ana',
      phrase: 'SYNC-EVENT-SECRET',
      entityName: 'person',
    })
    const redacted = redactSyncPayload(
      {
        id: 'PAYLOAD-ID',
        status: { phrase: 'PHRASE-IN-STATUS-SECRET' },
        type: { nested: { secret: 'TYPE-OBJECT-SECRET' } },
        response: {
          id: { deep: 'ID-OBJECT-SECRET' },
          status: { phrase: 'NESTED-STATUS-SECRET' },
        },
        events: [created],
      },
      [form('person', [field('name'), field('phrase', { type: 'password' })])],
    ) as {
      id: string
      status: { phrase: string }
      type: { nested: { secret: string } }
      response: { id: { deep: string }; status: { phrase: string } }
      events: Array<{ data: Record<string, unknown> }>
    }

    expect(redacted.id).toBe('PAYLOAD-ID')
    expect(redacted.status).toEqual({ phrase: HIDDEN_VALUE })
    expect(redacted.type).toEqual({ nested: { secret: HIDDEN_VALUE } })
    expect(redacted.response).toEqual({
      id: { deep: HIDDEN_VALUE },
      status: { phrase: HIDDEN_VALUE },
    })
    expect(redacted.events[0].data).toEqual({
      name: 'Ana',
      phrase: HIDDEN_VALUE,
      entityName: 'person',
    })
    expect(JSON.stringify(redacted)).not.toMatch(/SECRET/)
  })

  it('hides nested system-named scalar values in sync diagnostic payloads', () => {
    const redacted = redactSyncPayload(
      {
        id: 'PAYLOAD-ID',
        status: {
          id: 'SYNC-NESTED-ID-SECRET',
          status: 'SYNC-NESTED-STATUS-SECRET',
        },
        response: {
          data: {
            status: 'SYNC-DATA-STATUS-SECRET',
            name: 'SYNC-DATA-NAME-SECRET',
            userId: 'SYNC-USER-ID',
          },
          id: 'SYNC-RESP-ID',
        },
        failed: [
          {
            index: 0,
            eventGuid: 'g',
            error: 'failed',
            data: { status: 'FAILED-DATA-STATUS-SECRET', name: 'n' },
          },
        ],
      },
      [form('person', [field('name')])],
    ) as {
      id: string
      status: { id: string; status: string }
      response: { data: { status: string; name: string; userId: string }; id: string }
      failed: Array<{
        index: number
        eventGuid: string
        error: string
        data: { status: string; name: string }
      }>
    }

    expect(redacted).toEqual({
      id: 'PAYLOAD-ID',
      status: { id: HIDDEN_VALUE, status: HIDDEN_VALUE },
      response: {
        data: {
          status: HIDDEN_VALUE,
          name: HIDDEN_VALUE,
          userId: HIDDEN_VALUE,
        },
        id: HIDDEN_VALUE,
      },
      failed: [
        {
          index: HIDDEN_VALUE,
          eventGuid: HIDDEN_VALUE,
          error: HIDDEN_VALUE,
          data: { status: HIDDEN_VALUE, name: HIDDEN_VALUE },
        },
      ],
    })
    expect(JSON.stringify(redacted)).not.toMatch(/SECRET|SYNC-USER-ID|SYNC-RESP-ID/)
  })

  it('uses the current record data for conditional visibility in older events', () => {
    const components = [
      field('name'),
      field('employed'),
      field('occupation', { conditional: { show: true, when: 'employed', eq: 'yes' } }),
    ]
    const created = event('create-individual', 'person', {
      name: 'Ana',
      employed: 'yes',
      occupation: 'OCCUPATION-OLD-EVENT-SECRET',
    })
    const updated = event(
      'update-individual',
      'person',
      {
        name: 'Ana',
        employed: 'no',
        occupation: 'OCCUPATION-OLD-EVENT-SECRET',
      },
      1,
    )
    const source = {
      forms: [form('person', components)],
      openedAs: 'person',
      currentData: { ...updated.data },
      events: [created, updated],
    }

    expect(redactEntityData(source.currentData, source).occupation).toBe(HIDDEN_VALUE)
    const redacted = redactEvent(created, source) as { data: Record<string, unknown> }
    expect(redacted.data).toEqual({
      name: 'Ana',
      employed: 'yes',
      occupation: HIDDEN_VALUE,
      entityName: 'person',
    })
    expect(JSON.stringify(redacted)).not.toContain('OCCUPATION-OLD-EVENT-SECRET')
  })

  it('hides fields with no save event origin instead of guessing from entityName', () => {
    const forms = [
      form('person', [field('name')]),
      form('other', [field('name'), field('memo')]),
    ]
    const redacted = redactEntityData(
      {
        name: 'Ana',
        memo: 'MEMO-VALUE',
        entityName: 'other',
        guid: 'record-1',
        sync_status: 'synced',
        type: 'individual',
        version: 2,
      },
      { forms, openedAs: 'person', events: [] },
    )
    expect(redacted).toEqual({
      name: HIDDEN_VALUE,
      memo: HIDDEN_VALUE,
      entityName: 'other',
      guid: 'record-1',
      sync_status: 'synced',
      type: 'individual',
      version: 2,
    })

    const injected = redactEntityData(
      { name: 'Ana', memo: 'INJECTED-MEMO', entityName: 'other' },
      {
        forms,
        openedAs: 'person',
        events: [event('create-individual', 'person', { name: 'Ana' })],
      },
    )
    expect(injected).toEqual({
      name: 'Ana',
      memo: HIDDEN_VALUE,
      entityName: 'other',
    })
  })

  it('resolves archived form versions and keeps archived restrictions', () => {
    const active = form(
      'person',
      [field('name'), field('secret'), field('currentOnly')],
      undefined,
      '2.0.0',
    )
    const archived = form(
      'person',
      [field('name'), field('secret', { protected: true }), field('legacyOnly')],
      undefined,
      '1.0.0',
    )
    const history = [archived]
    const currentEvent = {
      ...event(
        'create-individual',
        'person',
        {
          name: 'Ana',
          secret: 'ARCHIVED-RESTRICTION-SECRET',
          legacyOnly: 'LEGACY-UNTRACEABLE',
        },
      ),
      formVersion: '2.0.0',
    }

    const current = redactEntityData(currentEvent.data, {
      forms: [active],
      entityFormHistory: history,
      openedAs: 'person',
      formVersion: '2.0.0',
      events: [currentEvent],
    })
    expect(current).toEqual({
      name: 'Ana',
      secret: HIDDEN_VALUE,
      legacyOnly: HIDDEN_VALUE,
      entityName: 'person',
    })

    const legacyEvent = {
      ...event(
        'create-individual',
        'person',
        { name: 'Ana', legacyOnly: 'LEGACY-VISIBLE', secret: 'OLD-SECRET' },
      ),
      formVersion: '1.0.0',
    }
    const legacy = redactEntityData(legacyEvent.data, {
      forms: [active],
      entityFormHistory: history,
      openedAs: 'person',
      formVersion: '1.0.0',
      events: [legacyEvent],
    })
    expect(legacy).toEqual({
      name: 'Ana',
      legacyOnly: 'LEGACY-VISIBLE',
      secret: HIDDEN_VALUE,
      entityName: 'person',
    })
  })

  it('does not modify the stored record or event objects', () => {
    const { data, source } = record(
      [form('person', [field('name'), field('secret', { protected: true })])],
      [
        {
          type: 'create-individual',
          entityName: 'person',
          data: { name: 'Ana', secret: 'secret-value' },
        },
      ],
    )
    const before = cloneDeep({ data, events: source.events })
    deepFreeze(data)
    deepFreeze(source.events)

    const redactedData = redactEntityData(data, source)
    const redactedEvent = redactEvent(source.events[0], source)

    expect({ data, events: source.events }).toEqual(before)
    expect(redactedData).not.toBe(data)
    expect(redactedEvent).not.toBe(source.events[0])
    expect(redactedEvent.data).not.toBe(source.events[0].data)
  })
})
