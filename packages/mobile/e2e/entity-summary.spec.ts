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

import { test, expect, type Page } from '@playwright/test'
import {
  clearAppState,
  loginAndNavigateToApp,
  seedTenantConfig,
  TEST_APP_ID,
  TEST_TENANT_CONFIG,
} from './helpers/mocks'

const FORM_CONFIG = {
  ...TEST_TENANT_CONFIG,
  entityForms: [
    {
      id: 'person',
      name: 'person',
      title: 'Person',
      formio: {
        display: 'form',
        components: [
          { key: 'name', type: 'textfield', input: true, label: 'Name' },
          {
            key: 'details',
            type: 'panel',
            input: false,
            title: 'Details',
            components: [
              { key: 'village', type: 'textfield', input: true, label: 'Village' },
              { key: 'phrase', type: 'password', input: true, label: 'Phrase', protected: true },
              { key: 'memo', type: 'textfield', input: true, label: 'Memo', mask: true },
              { key: 'caseCode', type: 'hidden', input: true, defaultValue: 'case-value' },
            ],
          },
          { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
        ],
      },
    },
  ],
}

const field = (key: string) => `input[name="data[${key}]"]`

type Component = Record<string, unknown>

const textField = (key: string, options: Component = {}): Component => ({
  key,
  type: 'textfield',
  input: true,
  label: key,
  ...options,
})

const configWith = (forms: Record<string, Component[]>) => ({
  ...TEST_TENANT_CONFIG,
  entityForms: Object.entries(forms).map(([name, components]) => ({
    id: name,
    name,
    title: name,
    entityType: 'individual',
    formio: {
      display: 'form',
      components: [
        ...components,
        { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
      ],
    },
  })),
})

/** Form.io can still redraw a form that just loaded, so this fills it until the values stay. */
const fillForm = (page: Page, values: Record<string, string>) =>
  expect(async () => {
    for (const [key, value] of Object.entries(values)) await page.locator(field(key)).fill(value)
    await page.waitForTimeout(250)
    for (const [key, value] of Object.entries(values)) {
      await expect(page.locator(field(key))).toHaveValue(value, { timeout: 100 })
    }
  }).toPass({ timeout: 15000 })

const submitForm = (page: Page) => page.locator('button[type="submit"]').click()

/** Creates a person and opens its detail page. */
const createPerson = async (page: Page, values: Record<string, string>) => {
  await page.goto(`/app/${TEST_APP_ID}/person/new`)
  await fillForm(page, values)
  await submitForm(page)
  await openPerson(page)
}

const openPerson = async (page: Page) => {
  await page.waitForURL(`**/app/${TEST_APP_ID}/person`, { timeout: 10000 })
  await page.locator('.v-list-item').first().click()
  await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/detail`, { timeout: 10000 })
}

const expectSummary = async (page: Page, values: Record<string, string>) => {
  const summary = page.locator('[data-testid="entity-summary-card"]')
  await expect(summary.locator('dt')).toHaveText(Object.keys(values), { timeout: 10000 })
  await expect(summary.locator('dd')).toHaveText(Object.values(values))
}

test.describe('Entity summary', () => {
  test.beforeEach(async ({ page }) => {
    await clearAppState(page)
  })

  test('respects form field visibility from create to detail', async ({ page }) => {
    await loginAndNavigateToApp(page, FORM_CONFIG)

    await page.goto(`/app/${TEST_APP_ID}/person/new`)
    await page.locator(field('name')).fill('Ana Reyes')
    await page.locator(field('village')).fill('San Isidro')
    await page.locator(field('phrase')).fill('phrase-value')
    await page.locator(field('memo')).fill('memo-value')
    await page.locator('button[type="submit"]').click()

    await page.waitForURL(`**/app/${TEST_APP_ID}/person`, { timeout: 10000 })
    await page.locator('.v-list-item').first().click()
    await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/detail`, { timeout: 10000 })

    const summary = page.locator('[data-testid="entity-summary-card"]')
    await expect(summary).toBeVisible({ timeout: 10000 })
    await expect(summary.locator('dt')).toHaveText(['Name', 'Village'])
    await expect(summary.locator('dd')).toHaveText(['Ana Reyes', 'San Isidro'])

    // The summary filters what it displays; the record itself stays complete.
    await page.locator('button[aria-label="Edit"]').click()
    await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/edit`, { timeout: 10000 })
    await expect(page.locator(field('phrase'))).toHaveValue('phrase-value')
    await expect(page.locator(field('memo'))).toHaveValue('memo-value')
  })

  test('lists the fields the current form definition declares', async ({ page }) => {
    const declared = [textField('name'), textField('village'), textField('occupation')]
    const columns = {
      key: 'columns',
      type: 'columns',
      input: false,
      columns: [{ components: [textField('remark', { protected: true })] }],
    }
    const values = { name: 'Ana Reyes', village: 'San Isidro', occupation: 'Farmer' }
    const listed = { Name: 'Ana Reyes', Village: 'San Isidro', Occupation: 'Farmer' }

    await loginAndNavigateToApp(
      page,
      configWith({ person: [...declared, textField('memo', { mask: true }), columns] }),
    )
    await createPerson(page, { ...values, memo: 'memo-value', remark: 'remark-value' })
    await expectSummary(page, listed)

    await seedTenantConfig(page, configWith({ person: declared }))
    await page.reload()
    await expectSummary(page, listed)

    await seedTenantConfig(page, configWith({ person: [textField('other')] }))
    await page.reload()
    await expect(page.locator('button[aria-label="View JSON"]')).toBeVisible({ timeout: 10000 })
    await expect(page.getByText('Create Individual')).toBeVisible()
    await expect(page.locator('[data-testid="entity-summary-card"]')).toHaveCount(0)
  })

  test('keeps the visibility of the creating form after saving through another', async ({
    page,
  }) => {
    await loginAndNavigateToApp(
      page,
      configWith({
        person: [textField('name'), textField('village'), textField('memo', { mask: true })],
        visit: [textField('name'), textField('memo'), textField('occupation')],
      }),
    )
    await createPerson(page, { name: 'Ana', village: 'San Isidro', memo: 'memo-value' })
    await expectSummary(page, { Name: 'Ana', Village: 'San Isidro' })

    const visitUrl = page.url().replace('/person/', '/visit/')
    for (const name of ['Ana R.', 'Ana Reyes']) {
      await page.goto(visitUrl.replace(/detail$/, 'edit'))
      await expect(page.locator(field('memo'))).toHaveValue('memo-value')
      await fillForm(page, { name, occupation: 'Farmer' })
      await submitForm(page)
      await page.waitForURL(visitUrl, { timeout: 10000 })
      await expectSummary(page, { Name: name, Village: 'San Isidro', Occupation: 'Farmer' })
    }
  })

  test('uses the first saving form after program changes', async ({ page }) => {
    const person = [textField('name')]
    const review = [textField('name'), textField('memo')]
    const visit = [textField('name'), textField('memo', { mask: true })]
    await loginAndNavigateToApp(page, configWith({ person, visit, review }))
    await createPerson(page, { name: 'Ana' })
    await expectSummary(page, { Name: 'Ana' })
    const visitUrl = page.url().replace('/person/', '/visit/')
    await page.goto(visitUrl.replace(/detail$/, 'edit'))
    await fillForm(page, { memo: 'sample' })
    await submitForm(page)
    await page.waitForURL(visitUrl)
    const reviewUrl = visitUrl.replace('/visit/', '/review/')
    await page.goto(reviewUrl.replace(/detail$/, 'edit'))
    await expect(page.locator(field('memo'))).toHaveValue('sample')
    await fillForm(page, { name: 'Ana Reyes' })
    await submitForm(page)
    await page.waitForURL(reviewUrl)
    await expectSummary(page, { Name: 'Ana Reyes' })
    await seedTenantConfig(page, configWith({ person, review }))
    await page.reload()
    await expectSummary(page, { Name: 'Ana Reyes' })
  })

  test('follows field conditions for the saved data', async ({ page }) => {
    await loginAndNavigateToApp(
      page,
      configWith({
        person: [
          textField('name'),
          textField('employed'),
          textField('occupation', {
            clearOnHide: false,
            conditional: { show: true, when: 'employed', eq: 'yes' },
          }),
        ],
      }),
    )
    await page.goto(`/app/${TEST_APP_ID}/person/new`)
    await fillForm(page, { name: 'Ana Reyes', employed: 'yes', occupation: 'Farmer' })
    await page.locator(field('employed')).fill('no')
    await expect(page.locator(field('occupation'))).toBeHidden()
    await submitForm(page)
    await openPerson(page)
    await expectSummary(page, { Name: 'Ana Reyes', Employed: 'no' })

    await page.locator('button[aria-label="Edit"]').click()
    await page.locator(field('employed')).fill('yes')
    await expect(page.locator(field('occupation'))).toHaveValue('Farmer')
    await submitForm(page)
    await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/detail`, { timeout: 10000 })
    await expectSummary(page, { Name: 'Ana Reyes', Employed: 'yes', Occupation: 'Farmer' })
  })

  const chainForm = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      textField(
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

  /** Writes a record the way a pull would, after the program store exists. */
  const installRecord = async (
    page: Page,
    formName: string,
    entityName: string,
    data: Record<string, string>,
    events: Array<{ type: string; entityName: string }>,
  ) => {
    const guid = `record-${entityName}-${events.length}-${formName}`
    await page.evaluate(
      async ({ appId, guid, formName, data, events }) => {
        const openDb = (name: string) =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name)
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
          })
        const write = (db: IDBDatabase, store: string, value: unknown) =>
          new Promise<void>((resolve, reject) => {
            const tx = db.transaction(store, 'readwrite')
            tx.objectStore(store).put(value)
            tx.oncomplete = () => resolve()
            tx.onerror = () => reject(tx.error)
          })
        const entities = await openDb(`entityStore_${appId}`)
        const eventDb = await openDb(`eventStore_${appId}`)
        const stamp = new Date().toISOString()
        const latest = { ...data, entityName: events.at(-1)?.entityName }
        const doc = {
          guid,
          type: 'individual',
          version: events.length,
          lastUpdated: stamp,
          name: data.name,
          data: latest,
        }
        await write(entities, 'entities', { id: guid, guid, initial: doc, modified: doc })
        for (const [index, event] of events.entries()) {
          await write(eventDb, 'events', {
            guid: `${guid}-${index}`,
            entityGuid: guid,
            type: event.type,
            timestamp: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
            userId: 'adapter',
            syncLevel: 2,
            data: { ...data, entityName: event.entityName },
          })
        }
        entities.close()
        eventDb.close()
        return formName
      },
      { appId: TEST_APP_ID, guid, formName, data, events },
    )
    return `/app/${TEST_APP_ID}/${formName}/${guid}/detail`
  }

  const openInstalled = async (page: Page, detailUrl: string) => {
    await page.goto(detailUrl)
    await expect(page.locator('button[aria-label="View JSON"]')).toBeVisible({ timeout: 10000 })
  }

  test('keeps the summary after an adapter update names the entity type', async ({ page }) => {
    await loginAndNavigateToApp(
      page,
      configWith({ farmer: [textField('name'), textField('village')] }),
    )
    await page.goto(`/app/${TEST_APP_ID}/farmer/new`)
    await fillForm(page, { name: 'Ana', village: 'San Isidro' })
    await submitForm(page)
    await page.waitForURL(`**/app/${TEST_APP_ID}/farmer`, { timeout: 10000 })
    await page.locator('.v-list-item').first().click()
    await page.waitForURL(`**/app/${TEST_APP_ID}/farmer/*/detail`, { timeout: 10000 })
    await expectSummary(page, { Name: 'Ana', Village: 'San Isidro' })

    const guid = page.url().split('/').at(-2)
    await page.evaluate(
      async ({ appId, guid }) => {
        const openDb = (name: string) =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name)
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
          })
        const entities = await openDb(`entityStore_${appId}`)
        const eventDb = await openDb(`eventStore_${appId}`)
        const stored = await new Promise<{
          modified: { data: Record<string, string>; version: number; lastUpdated: string }
        }>((resolve, reject) => {
          const request = entities.transaction('entities').objectStore('entities').get(guid)
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
        stored.modified.data.entityName = 'individual'
        stored.modified.version += 1
        const stamp = new Date().toISOString()
        stored.modified.lastUpdated = stamp
        await new Promise<void>((resolve, reject) => {
          const tx = entities.transaction('entities', 'readwrite')
          tx.objectStore('entities').put(stored)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
        await new Promise<void>((resolve, reject) => {
          const tx = eventDb.transaction('events', 'readwrite')
          tx.objectStore('events').put({
            guid: `adapter-${guid}`,
            entityGuid: guid,
            type: 'update-individual',
            timestamp: stamp,
            userId: 'adapter',
            syncLevel: 2,
            data: { ...stored.modified.data, entityName: 'individual' },
          })
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
        entities.close()
        eventDb.close()
      },
      { appId: TEST_APP_ID, guid },
    )
    await page.reload()
    await expectSummary(page, { Name: 'Ana', Village: 'San Isidro' })
  })

  test('shows a pulled record when one form has that entity type', async ({ page }) => {
    await loginAndNavigateToApp(
      page,
      configWith({
        farmer: [textField('name'), textField('village'), textField('secret', { mask: true })],
      }),
    )
    await openInstalled(
      page,
      await installRecord(
        page,
        'farmer',
        'individual',
        { name: 'Ana', village: 'San Isidro', secret: 'hidden' },
        [{ type: 'create-individual', entityName: 'individual' }],
      ),
    )
    await expectSummary(page, { Name: 'Ana', Village: 'San Isidro' })
  })

  test('shows nothing when two forms have the pulled entity type', async ({ page }) => {
    await loginAndNavigateToApp(
      page,
      configWith({
        farmer: [textField('name')],
        member: [textField('name')],
      }),
    )
    await openInstalled(
      page,
      await installRecord(page, 'farmer', 'individual', { name: 'Ana' }, [
        { type: 'create-individual', entityName: 'individual' },
      ]),
    )
    await expect(page.locator('[data-testid="entity-summary-card"]')).toHaveCount(0)
  })

  test('opens a long equality chain without delaying the detail page', async ({ page }) => {
    const count = 20
    await loginAndNavigateToApp(page, configWith({ screen: chainForm(count) }))
    const answers = Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`q${index}`, 'yes']),
    )
    const detailUrl = await installRecord(page, 'screen', 'screen', answers, [
      { type: 'create-individual', entityName: 'screen' },
    ])
    await page.goto(detailUrl, { waitUntil: 'commit' })
    await expect(page.locator('[data-testid="entity-summary-card"] dt')).toHaveCount(count, {
      timeout: 1500,
    })
  })
})
