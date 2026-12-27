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
import { createApp, defineComponent, h, nextTick, type App, type Component } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import {
  EventApplierService,
  SyncLevel,
  type EntityDoc,
  type EntityPair,
  type EntityStore,
  type EventStore,
  type FormSubmission,
} from '@idpass/data-collect-core'

vi.unmock('@idpass/data-collect-core')

const context = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  program: {} as Record<string, unknown>,
  store: {} as Record<string, unknown>,
  submit: (() => {}) as (data: Record<string, unknown>) => void,
}))

vi.mock('@/store/syncService', () => ({
  useSyncService: () => ({ refreshCounts: vi.fn() }),
}))
vi.mock('vue-router', () => ({
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
  useRoute: () => ({ params: context.params }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/database', () => ({
  useDatabase: () => ({ tenantapps: { find: () => ({ exec: async () => [context.program] }) } }),
}))
vi.mock('@/store', () => ({
  get store() {
    return context.store
  },
}))
// Stands in for Form.io: hands back the loaded data with the changes on top.
vi.mock('@/components/FormioWrapper.vue', () => ({
  default: defineComponent({
    props: ['form', 'submission'],
    emits: ['submit', 'error'],
    setup(props, { emit }) {
      context.submit = (changes) => emit('submit', { data: { ...props.submission.data, ...changes } })
      return () => h('div')
    },
  }),
}))

import EditView from '../EditView.vue'
import DetailView from '../DetailView.vue'

const V1 = '1.0.0+aaaa1111'
const V2 = '1.0.1+bbbb2222'

const makeForm = (name: string, entityType: string, version = V1) => ({
  name,
  title: name,
  entityType,
  version,
  formio: { components: [] },
})

/** The device's store, with the real rules for applying an event to an entity. */
const createStore = () => {
  const entities = new Map<string, EntityPair>()
  const events: FormSubmission[] = []
  const eventStore = {
    saveEvent: async (event: FormSubmission) => {
      events.push(event)
      return event.guid
    },
    logAuditEntry: async () => undefined,
  } as unknown as EventStore
  const entityStore = {
    getEntity: async (guid: string) => entities.get(guid) ?? null,
    saveEntity: async (initial: EntityDoc, modified: EntityDoc) => {
      entities.set(modified.guid, { guid: modified.guid, initial, modified })
    },
    getAllEntities: async () => [...entities.values()],
    searchEntities: async () => [],
    savePotentialDuplicates: async () => undefined,
  } as unknown as EntityStore
  const applier = new EventApplierService(eventStore, entityStore)

  return {
    submitForm: (event: FormSubmission) => applier.submitForm(event),
    searchEntities: async ([{ guid }]: Array<{ guid: string }>) => [entities.get(guid)].filter(Boolean),
    getAllEvents: async () => events,
    entity: (guid: string) => entities.get(guid)!.modified as EntityDoc & { memberIds?: string[] },
    lastEvent: () => events.at(-1)!,
  }
}

describe('a record whose form version or definition differs from the active one', () => {
  let device: ReturnType<typeof createStore>
  let app: App | undefined
  let container: HTMLElement

  const save = (type: string, entityGuid: string, data: Record<string, unknown>, formVersion = V1) =>
    device.submitForm({
      guid: `${type}-${entityGuid}`,
      entityGuid,
      type,
      data,
      formVersion,
      timestamp: '2026-01-01T00:00:00.000Z',
      userId: 'user',
      syncLevel: SyncLevel.LOCAL,
    } as FormSubmission)

  const open = async (view: Component, entity: string, guid: string) => {
    context.params = { id: 'demo', entity, guid }
    app = createApp({ render: () => h(view) })
    app.use(createVuetify({ components }))
    app.config.globalProperties.$router = { push: vi.fn() } as never
    container = document.body.appendChild(document.createElement('div'))
    app.mount(container)
    await vi.waitFor(() => expect(container.querySelector('.v-card')).not.toBeNull())
    await nextTick()
  }

  beforeEach(async () => {
    device = createStore()
    context.store = device
    await save('create-individual', 'ada', { name: 'Ada', entityName: 'person' })
    await save('create-group', 'home', {
      name: 'Home',
      entityName: 'household',
      members: [{ guid: 'ada', type: 'individual' }],
    })
  })

  afterEach(() => {
    app?.unmount()
    app = undefined
    container?.remove()
  })

  it.each([
    ['individual', 'active', 'person', 'ada'],
    ['individual', 'removed', 'person', 'ada'],
    ['group', 'active', 'household', 'home'],
    ['group', 'removed', 'household', 'home'],
  ])('keeps the type and members of an edited %s whose form is %s', async (type, state, formName, guid) => {
    const form = makeForm(formName, type)
    const other = makeForm('other', 'group')
    context.program =
      state === 'active' ? { entityForms: [other, form] } : { entityForms: [other], entityFormHistory: [form] }
    const members = device.entity(guid).memberIds
    await open(EditView, formName, guid)

    context.submit({ name: 'Renamed' })
    await vi.waitFor(() => expect(device.entity(guid).data.name).toBe('Renamed'))

    expect(device.lastEvent()).toMatchObject({ type: `update-${type}`, entityGuid: guid, formVersion: V1 })
    expect(device.entity(guid).type).toBe(type)
    expect(device.entity(guid).memberIds).toEqual(members)
    expect(device.entity('home').memberIds).toEqual(['ada'])
    expect(device.entity('ada').type).toBe('individual')
  })

  it.each([
    ['older', V1, V2],
    ['newer', V2, V1],
  ])('says that the form version differs when it is %s than the active one', async (_label, saved, active) => {
    await save('update-individual', 'ada', { name: 'Ada' }, saved)
    context.program = { entityForms: [makeForm('person', 'individual', active)] }

    await open(DetailView, 'person', 'ada')

    const badge = container.querySelector('[data-testid="different-form-version-badge"]')
    expect(badge?.textContent?.trim()).toBe(`Different form version: v${saved}`)
  })
})
