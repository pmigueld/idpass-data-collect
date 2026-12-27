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
})
