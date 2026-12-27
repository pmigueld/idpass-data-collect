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

import { vi } from 'vitest'
import { FormClassifier } from '@idpass/data-collect-core/services/FormClassifier'
import { SyncLevel } from '@idpass/data-collect-core/interfaces/types'
import { resolveEntityForm, isNewerProgramVersion } from '@idpass/data-collect-core/utils/formVersioning'

/**
 * In-memory stand-ins for the program list and each program's records, so the
 * real views can run in jsdom. This file must not import app code: the
 * `vi.mock` factories load it while the app modules are still loading.
 */

type Data = Record<string, unknown>
type FakeEvent = { guid: string; entityGuid: string; type: string; timestamp: string; userId: string; syncLevel: SyncLevel; data: Data }
type Snapshot = { guid: string; lastUpdated: string; version: number; type: string; name?: string; data: Data }
type FakeRecord = { guid: string; initial: Snapshot; modified: Snapshot }

export const PROGRAM_A = 'program-a'
export const PROGRAM_B = 'program-b'

const makeProgram = (id: string, name: string, formio: unknown = { components: [] }) => ({
  id,
  name,
  description: `${name} description`,
  version: '1.0.0',
  syncServerUrl: 'http://localhost:3000',
  entityForms: [
    { id: 'household', name: 'household', title: 'Household', entityType: 'group', formio },
    { id: 'person', name: 'person', title: 'Person', entityType: 'individual', formio },
  ],
  programs: [{ id: 7, name: 'Cash Grant' }],
  claim169: { enabled: true, trustedIssuers: [{ issuerId: 'did:web:issuer.example', publicKey: { ed25519: 'key' } }] },
  _data: { authConfigs: [] as unknown[] },
})

export const programs: ReturnType<typeof makeProgram>[] = []
const records = new Map<string, FakeRecord[]>()
const events = new Map<string, FakeEvent[]>()
let openId = PROGRAM_A

const listFor = <T>(map: Map<string, T[]>) => {
  if (!map.has(openId)) map.set(openId, [])
  return map.get(openId)!
}

export const openProgram = (id: string) => {
  openId = id
}

/** Two programs with no records, sharing the given form definition. */
export const resetFakeData = (formio?: unknown) => {
  records.clear()
  events.clear()
  programs.splice(0, programs.length, makeProgram(PROGRAM_A, 'Field Survey', formio), makeProgram(PROGRAM_B, 'Clinic Visits', formio))
  openProgram(PROGRAM_A)
}

const submitForm = async (event: FakeEvent) => {
  listFor(events).push(event)
  const list = listFor(records)
  const existing = list.find((record) => record.guid === event.entityGuid)
  const snapshot: Snapshot = {
    guid: event.entityGuid,
    lastUpdated: event.timestamp,
    version: (existing?.modified.version ?? 0) + 1,
    type: existing?.modified.type ?? (event.type.endsWith('group') ? 'group' : 'individual'),
    data: { ...existing?.modified.data, ...event.data },
  }
  if (existing) existing.modified = snapshot
  else list.push({ guid: event.entityGuid, initial: snapshot, modified: snapshot })
}

/** Save a record the way another session would have, leaving it waiting to sync. */
export const addRecord = async (programId: string, guid: string, data: Data, form = 'household') => {
  openProgram(programId)
  await submitForm({
    guid: `event-${guid}`,
    entityGuid: guid,
    type: form === 'household' ? 'create-group' : 'create-individual',
    timestamp: '2026-01-01T00:00:00.000Z',
    userId: 'admin',
    syncLevel: SyncLevel.LOCAL,
    data: { entityName: form, _displayName: data.name, ...data },
  })
}

const store = {
  getAllEntities: vi.fn(async () => [...listFor(records)]),
  getAllEvents: vi.fn(async () => [...listFor(events)]),
  getUnsyncedEventsCount: vi.fn(
    async () => listFor(events).filter((event) => event.syncLevel === SyncLevel.LOCAL).length
  ),
  searchEntities: vi.fn(async ([{ guid }]: [{ guid: string }]) =>
    // A copy, like the real store: a page keeps the record as it was when read.
    listFor(records).filter((record) => record.guid === guid).map((record) => ({ ...record }))
  ),
  submitForm: vi.fn(submitForm),
  syncWithSyncServer: vi.fn(async () => {
    listFor(events).forEach((event) => (event.syncLevel = SyncLevel.REMOTE))
  }),
}

export const storeModule = {
  store,
  initStore: vi.fn(async (id: string) => {
    openProgram(id)
    return store
  }),
  closeStore: vi.fn(async () => {}),
  getEventStore: () => null,
}

type Query = { selector?: { id?: string } }
const matching = ({ selector }: Query) => programs.filter((program) => !selector?.id || program.id === selector.id)

const tenantapps = {
  find: (query: Query = {}) => ({
    exec: async () => matching(query),
    $: {
      subscribe: (listener: (results: unknown[]) => void) => {
        listener(matching(query))
        return { unsubscribe: () => {} }
      },
    },
  }),
  findOne: (query: Query) => ({ exec: async () => matching(query)[0] ?? null }),
}

const database = { tenantapps, collections: { tenantapps } }

export const databaseModule = { useDatabase: () => database, getDatabase: async () => database }

export const coreModule = { SyncLevel, FormClassifier, resolveEntityForm, isNewerProgramVersion }
