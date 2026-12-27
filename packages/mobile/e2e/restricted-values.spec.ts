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
  TEST_APP_ID,
  TEST_TENANT_CONFIG,
} from './helpers/mocks'

const SECRETS = {
  phrase: 'phrase-secret-value',
  memo: 'memo-secret-value',
  caseCode: 'case-secret-value',
  occupation: 'occupation-secret-value',
} as const

const RESTRICTED_CONFIG = {
  ...TEST_TENANT_CONFIG,
  entityForms: [
    {
      id: 'person',
      name: 'person',
      title: 'Person',
      entityType: 'individual',
      formio: {
        display: 'form',
        components: [
          { key: 'name', type: 'textfield', input: true, label: 'Name' },
          { key: 'village', type: 'textfield', input: true, label: 'Village' },
          { key: 'employed', type: 'textfield', input: true, label: 'Employed' },
          {
            key: 'occupation',
            type: 'textfield',
            input: true,
            label: 'Occupation',
            clearOnHide: false,
            conditional: { show: true, when: 'employed', eq: 'yes' },
          },
          {
            key: 'details',
            type: 'panel',
            input: false,
            title: 'Details',
            components: [
              { key: 'phrase', type: 'password', input: true, label: 'Phrase' },
              { key: 'memo', type: 'textfield', input: true, label: 'Memo', mask: true },
              {
                key: 'caseCode',
                type: 'hidden',
                input: true,
                defaultValue: SECRETS.caseCode,
              },
            ],
          },
          { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
        ],
      },
    },
  ],
}

const field = (key: string) => `input[name="data[${key}]"]`

const fillForm = (page: Page, values: Record<string, string>) =>
  expect(async () => {
    for (const [key, value] of Object.entries(values)) await page.locator(field(key)).fill(value)
    await page.waitForTimeout(250)
    for (const [key, value] of Object.entries(values)) {
      await expect(page.locator(field(key))).toHaveValue(value, { timeout: 100 })
    }
  }).toPass({ timeout: 15000 })



const SYSTEM_CONTAINER_CONFIG = {
  ...TEST_TENANT_CONFIG,
  entityForms: [
    {
      id: 'person',
      name: 'person',
      title: 'Person',
      entityType: 'individual',
      formio: {
        display: 'form',
        components: [
          { key: 'name', type: 'textfield', input: true, label: 'Name' },
          {
            key: 'status',
            type: 'container',
            input: true,
            label: 'Status',
            components: [
              { key: 'note', type: 'password', input: true, label: 'Note' },
            ],
          },
          { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
        ],
      },
    },
  ],
}

const EMPTY_HISTORY_CONFIG = {
  ...TEST_TENANT_CONFIG,
  entityForms: [
    {
      id: 'person',
      name: 'person',
      title: 'Person',
      entityType: 'individual',
      formio: {
        display: 'form',
        components: [
          { key: 'name', type: 'textfield', input: true, label: 'Name' },
          { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
        ],
      },
    },
    {
      id: 'other',
      name: 'other',
      title: 'Other',
      entityType: 'record',
      formio: {
        display: 'form',
        components: [
          { key: 'name', type: 'textfield', input: true, label: 'Name' },
          { key: 'memo', type: 'textfield', input: true, label: 'Memo' },
          { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
        ],
      },
    },
  ],
}

const VERSIONED_CONFIG = {
  ...TEST_TENANT_CONFIG,
  entityForms: [
    {
      id: 'person',
      name: 'person',
      title: 'Person',
      entityType: 'individual',
      version: '2.0.0',
      formio: {
        display: 'form',
        components: [
          { key: 'name', type: 'textfield', input: true, label: 'Name' },
          { key: 'secret', type: 'textfield', input: true, label: 'Secret' },
          { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
        ],
      },
    },
  ],
  entityFormHistory: [
    {
      id: 'person',
      name: 'person',
      title: 'Person',
      entityType: 'individual',
      version: '1.0.0',
      formio: {
        display: 'form',
        components: [
          { key: 'name', type: 'textfield', input: true, label: 'Name' },
          { key: 'secret', type: 'textfield', input: true, label: 'Secret', mask: true },
          { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
        ],
      },
    },
  ],
}

interface InstalledEvent {
  type: string
  data?: Record<string, unknown>
  entityName?: string
  formVersion?: string
}

const installRecord = async (
  page: Page,
  options: {
    formName: string
    guid: string
    data: Record<string, unknown>
    events: InstalledEvent[]
    formVersion?: string
  },
) => {
  const { formName, guid, data, events, formVersion } = options
  await page.evaluate(
    async ({ appId, formName, guid, data, events, formVersion }) => {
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
      const latest = events.at(-1)
      const latestData = {
        ...(latest?.data ?? data),
        entityName:
          latest?.entityName ??
          (typeof data.entityName === 'string' ? data.entityName : formName),
      }
      const stamp = new Date(Date.UTC(2026, 0, 1, 0, events.length)).toISOString()
      const doc = {
        guid,
        type: 'individual',
        version: events.length,
        lastUpdated: stamp,
        name: data.name,
        ...(formVersion ? { formVersion } : {}),
        data: latestData,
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
          ...(event.formVersion ? { formVersion: event.formVersion } : {}),
          data: { ...(event.data ?? data), entityName: event.entityName ?? formName },
        })
      }
      entities.close()
      eventDb.close()
    },
    { appId: TEST_APP_ID, formName, guid, data, events, formVersion },
  )
  return `/app/${TEST_APP_ID}/${formName}/${guid}/detail`
}

const openDetail = async (page: Page, url: string) => {
  await page.goto(url)
  await expect(page.locator('button[aria-label="View JSON"]')).toBeVisible({ timeout: 10000 })
}

const expectSecretsAbsent = async (page: Page, secrets: string[]) => {
  const text = await page.locator('body').innerText()
  for (const secret of secrets) expect(text).not.toContain(secret)
}

test.describe('Restricted values', () => {
  test.beforeEach(async ({ page }) => {
    await clearAppState(page)
  })

  test('View JSON and events replace restricted values with a marker', async ({ page }) => {
    await loginAndNavigateToApp(page, RESTRICTED_CONFIG)
    await page.goto(`/app/${TEST_APP_ID}/person/new`)
    await fillForm(page, {
      name: 'Ana Reyes',
      village: 'San Isidro',
      employed: 'yes',
      occupation: SECRETS.occupation,
      phrase: SECRETS.phrase,
      memo: SECRETS.memo,
    })
    await page.locator(field('employed')).fill('no')
    await expect(page.locator(field('occupation'))).toBeHidden()
    await page.locator('button[type="submit"]').click()

    await page.waitForURL(`**/app/${TEST_APP_ID}/person`, { timeout: 10000 })
    await page.locator('.v-list-item').first().click()
    await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/detail`, { timeout: 10000 })

    await page.locator('button[aria-label="View JSON"]').click()
    const jsonBlock = page.locator('.v-dialog .json-block')
    await expect(jsonBlock).toBeVisible({ timeout: 10000 })
    await expect(jsonBlock).toContainText('"name": "Ana Reyes"')
    await expect(jsonBlock).toContainText(`"phrase": "[hidden]"`)
    await expect(jsonBlock).toContainText(`"memo": "[hidden]"`)
    await expect(jsonBlock).toContainText(`"caseCode": "[hidden]"`)
    await expect(jsonBlock).toContainText(`"occupation": "[hidden]"`)

    await page.getByRole('button', { name: 'Close' }).click()
    await page.locator('.v-expansion-panel-title').first().click()
    const eventText = page.locator('.v-expansion-panel-text').first()
    await expect(eventText).toBeVisible({ timeout: 10000 })
    await expect(eventText).toContainText(`"phrase": "[hidden]"`)
    await expect(eventText).toContainText(`"memo": "[hidden]"`)
    await expect(eventText).toContainText(`"caseCode": "[hidden]"`)
    await expect(eventText).toContainText(`"occupation": "[hidden]"`)

    const pageText = await page.locator('body').innerText()
    for (const secret of Object.values(SECRETS)) {
      expect(pageText).not.toContain(secret)
    }
  })

  test('still shows ordinary fields in View JSON and events', async ({ page }) => {
    await loginAndNavigateToApp(page, RESTRICTED_CONFIG)
    await page.goto(`/app/${TEST_APP_ID}/person/new`)
    await fillForm(page, {
      name: 'Ana Reyes',
      village: 'San Isidro',
      employed: 'yes',
      occupation: 'Farmer',
      phrase: SECRETS.phrase,
      memo: SECRETS.memo,
    })
    await page.locator('button[type="submit"]').click()
    await page.waitForURL(`**/app/${TEST_APP_ID}/person`, { timeout: 10000 })
    await page.locator('.v-list-item').first().click()
    await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/detail`, { timeout: 10000 })

    await page.locator('button[aria-label="View JSON"]').click()
    const jsonBlock = page.locator('.v-dialog .json-block')
    await expect(jsonBlock).toContainText('"name": "Ana Reyes"')
    await expect(jsonBlock).toContainText('"village": "San Isidro"')
    await expect(jsonBlock).toContainText('"occupation": "Farmer"')
    await expect(jsonBlock).not.toContainText(SECRETS.phrase)
  })
  test('hides restricted children of a system-named container in View JSON and events', async ({
    page,
  }) => {
    const secret = 'SYSTEM-CONTAINER-SECRET'
    const extra = 'SYSTEM-CONTAINER-EXTRA-SECRET'
    await loginAndNavigateToApp(page, SYSTEM_CONTAINER_CONFIG)
    await openDetail(
      page,
      await installRecord(page, {
        formName: 'person',
        guid: 'system-container-record',
        data: {
          name: 'Ana',
          status: { note: secret, extra },
          entityName: 'person',
        },
        events: [{ type: 'create-individual' }],
      }),
    )

    await page.locator('button[aria-label="View JSON"]').click()
    const jsonBlock = page.locator('.v-dialog .json-block')
    await expect(jsonBlock).toContainText('"name": "Ana"')
    await expect(jsonBlock).toContainText(`"note": "[hidden]"`)
    await expect(jsonBlock).toContainText(`"extra": "[hidden]"`)
    await page.getByRole('button', { name: 'Close' }).click()

    await page.locator('.v-expansion-panel-title').first().click()
    const eventText = page.locator('.v-expansion-panel-text').first()
    await expect(eventText).toContainText(`"note": "[hidden]"`)
    await expect(eventText).toContainText(`"extra": "[hidden]"`)
    await expectSecretsAbsent(page, [secret, extra])
  })

  test('hides currently conditionally hidden values in older events', async ({ page }) => {
    const secret = 'OLD-EVENT-OCCUPATION-SECRET'
    await loginAndNavigateToApp(page, RESTRICTED_CONFIG)
    await openDetail(
      page,
      await installRecord(page, {
        formName: 'person',
        guid: 'conditional-history-record',
        data: { name: 'Ana' },
        events: [
          {
            type: 'create-individual',
            data: { name: 'Ana', employed: 'yes', occupation: secret },
          },
          {
            type: 'update-individual',
            data: { name: 'Ana', employed: 'no', occupation: secret },
          },
        ],
      }),
    )

    await page.locator('button[aria-label="View JSON"]').click()
    await expect(page.locator('.v-dialog .json-block')).toContainText('"occupation": "[hidden]"')
    await page.getByRole('button', { name: 'Close' }).click()

    const createdPanel = page.locator('.v-expansion-panel').filter({ hasText: 'Create Individual' })
    await createdPanel.locator('.v-expansion-panel-title').click()
    await expect(createdPanel.locator('.v-expansion-panel-text')).toContainText(
      '"occupation": "[hidden]"',
    )
    await expectSecretsAbsent(page, [secret])
  })

  test('hides untraceable data when the record has no save events', async ({ page }) => {
    const name = 'Ana'
    const memo = 'EMPTY-HISTORY-MEMO-SECRET'
    await loginAndNavigateToApp(page, EMPTY_HISTORY_CONFIG)
    await openDetail(
      page,
      await installRecord(page, {
        formName: 'person',
        guid: 'empty-history-record',
        data: { name, memo, entityName: 'other' },
        events: [],
      }),
    )

    await page.locator('button[aria-label="View JSON"]').click()
    const jsonBlock = page.locator('.v-dialog .json-block')
    await expect(jsonBlock).toContainText('"name": "[hidden]"')
    await expect(jsonBlock).toContainText('"memo": "[hidden]"')
    await expect(jsonBlock).toContainText('"entityName": "other"')
    await expectSecretsAbsent(page, [memo])
  })

  test('keeps restrictions from an archived form version', async ({ page }) => {
    const secret = 'ARCHIVED-VERSION-SECRET'
    await loginAndNavigateToApp(page, VERSIONED_CONFIG)
    await openDetail(
      page,
      await installRecord(page, {
        formName: 'person',
        guid: 'versioned-record',
        formVersion: '2.0.0',
        data: { name: 'Ana', secret },
        events: [{ type: 'create-individual', formVersion: '2.0.0' }],
      }),
    )

    await page.locator('button[aria-label="View JSON"]').click()
    await expect(page.locator('.v-dialog .json-block')).toContainText('"secret": "[hidden]"')
    await page.getByRole('button', { name: 'Close' }).click()

    await page.locator('.v-expansion-panel-title').first().click()
    await expect(page.locator('.v-expansion-panel-text').first()).toContainText(
      '"secret": "[hidden]"',
    )
    await expectSecretsAbsent(page, [secret])
  })

})
