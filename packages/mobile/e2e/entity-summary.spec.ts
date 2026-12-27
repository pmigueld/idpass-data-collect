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

import { test, expect } from '@playwright/test'
import {
  clearAppState,
  loginAndNavigateToApp,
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
})
