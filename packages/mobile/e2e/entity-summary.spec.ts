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
})
