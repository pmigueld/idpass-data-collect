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

import { test, expect, type Locator, type Page } from '@playwright/test'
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
            key: 'status',
            type: 'select',
            input: true,
            label: 'Status',
            widget: 'html5',
            defaultValue: 'active',
            data: { values: [{ label: 'Active', value: 'active' }, { label: 'Moved', value: 'moved' }] },
          },
          {
            key: 'phones',
            type: 'textfield',
            input: true,
            label: 'Phones',
            multiple: true,
            defaultValue: ['111', '222'],
          },
          { key: 'submit', type: 'button', action: 'submit', label: 'Submit', input: true },
        ],
      },
    },
  ],
}

const nameField = (page: Page) => page.locator('input[name="data[name]"]')

/** Creates a person and opens its detail page. */
const createPerson = async (page: Page, name: string) => {
  await page.goto(`/app/${TEST_APP_ID}/person/new`)
  await expect(async () => {
    await nameField(page).fill(name)
    // Form.io can still redraw a form that just loaded.
    await page.waitForTimeout(250)
    await expect(nameField(page)).toHaveValue(name, { timeout: 100 })
  }).toPass({ timeout: 15000 })
  await page.locator('button[type="submit"]').click()
  await page.waitForURL(`**/app/${TEST_APP_ID}/person`, { timeout: 10000 })
  await page.locator('.v-list-item').first().click()
  await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/detail`, { timeout: 10000 })
}

/** Whether the whole control is on screen and receives taps from edge to edge. */
const isFullyTappable = (control: Locator) =>
  control.evaluate((element) => {
    const { left, right, top, bottom, width, height } = element.getBoundingClientRect()
    const inset = 12
    const points = [
      [(left + right) / 2, (top + bottom) / 2],
      [left + inset, top + inset],
      [right - inset, top + inset],
      [left + inset, bottom - inset],
      [right - inset, bottom - inset],
    ]
    return (
      width >= 48 &&
      height >= 48 &&
      left >= 0 &&
      right <= document.documentElement.clientWidth &&
      points.every(([x, y]) => element.contains(document.elementFromPoint(x, y)))
    )
  })

test.describe('Navigation', () => {
  test.beforeEach(async ({ page }) => {
    await clearAppState(page)
  })

  test('keeps the record actions whole and tappable on narrow screens', async ({ page }) => {
    await loginAndNavigateToApp(page, FORM_CONFIG)
    for (const name of ['Ana', 'Maria Concepcion de los Santos-Villanueva', 'M'.repeat(60)]) {
      await createPerson(page, name)
      for (const width of [320, 336, 360, 412]) {
        await page.setViewportSize({ width, height: 740 })
        for (const action of ['Edit', 'View JSON']) {
          await expect
            .poll(() => isFullyTappable(page.getByRole('button', { name: action })), {
              message: `${action} at ${width}px for ${name}`,
              timeout: 3000,
            })
            .toBe(true)
        }
      }
    }
  })

  test('asks before leaving a record with changes that are not saved', async ({ page }) => {
    await loginAndNavigateToApp(page, FORM_CONFIG)
    await createPerson(page, 'Ana')
    const detailUrl = page.url()
    const prompts: string[] = []
    page.on('dialog', async (dialog) => {
      prompts.push(dialog.message())
      await dialog.accept()
    })
    const edits: Array<[string, () => Promise<void>]> = [
      ['no change', async () => {}],
      ['typing', () => nameField(page).fill('Ana Reyes')],
      ['clearing a choice', () => page.locator('select[name="data[status]"]').press('Delete')],
      ['removing a value', () => page.locator('[ref="removeRow"]').first().click()],
    ]

    for (const [what, edit] of edits) {
      prompts.length = 0
      await page.getByRole('button', { name: 'Edit' }).click()
      await expect(nameField(page)).toHaveValue('Ana', { timeout: 10000 })
      await page.waitForTimeout(500)
      await edit()
      await page.getByRole('button', { name: 'Cancel' }).click()
      await page.waitForURL(detailUrl, { timeout: 10000 })
      expect(prompts, what).toHaveLength(what === 'no change' ? 0 : 1)
    }
  })

  test('returns to detail after saving a versioned individual without a leave prompt', async ({ page }) => {
    const version = '1.0.0+abcd1234'
    await loginAndNavigateToApp(page, {
      ...FORM_CONFIG,
      entityForms: [{ ...FORM_CONFIG.entityForms[0], entityType: 'individual', version }],
    })
    await createPerson(page, 'Ana')
    const detailUrl = page.url()
    const prompts: string[] = []
    page.on('dialog', async (dialog) => {
      prompts.push(dialog.message())
      await dialog.accept()
    })
    await page.getByRole('button', { name: 'Edit' }).click()
    await expect(page.locator('.v-app-bar-title')).toHaveText('Edit Person')
    await expect(nameField(page)).toHaveValue('Ana')
    await nameField(page).fill('Ana Reyes')
    await page.locator('button[type="submit"]').click()
    await page.waitForURL(detailUrl)
    await expect(page.locator('.v-app-bar-title')).toHaveText('Ana Reyes')
    expect(prompts).toEqual([])
    for (const action of ['Create Individual', 'Update Individual']) {
      const panel = page.locator('.v-expansion-panel').filter({ hasText: action })
      await panel.locator('.v-expansion-panel-title').click()
      await expect(panel.locator('pre').last()).toContainText(`"formVersion": "${version}"`)
    }
  })

  test('ends an expired session without leaving the program opened since', async ({ page }) => {
    const [first, second] = ['first', 'second'].map((id) => ({ ...TEST_TENANT_CONFIG, id, name: `Program ${id}` }))
    const signIn = async (id: string) => {
      await page.goto(`/app/${id}/login`)
      await page.fill('input[type="email"]', 'test@example.com')
      await page.fill('input[type="password"]', 'password123')
      await page.click('button[type="submit"]')
      await page.locator('button:has-text("Sync")').waitFor({ state: 'visible', timeout: 15000 })
    }
    const title = page.locator('.v-app-bar-title')
    await loginAndNavigateToApp(page)
    await seedTenantConfig(page, first)
    await seedTenantConfig(page, second)
    await signIn(second.id)

    let expire!: () => void
    const expired = new Promise<void>((resolve) => (expire = resolve))
    // Only this sync is refused, so a later one cannot be what ends the session.
    await page.route(
      (url) => url.pathname.endsWith('/api/sync/pull') && url.searchParams.get('configId') === first.id,
      async (route) => {
        await expired
        await route.fulfill({ status: 401, contentType: 'application/json', body: '{}' })
      },
      { times: 1 },
    )
    const pulling = page.waitForRequest((request) => request.url().includes(`configId=${first.id}`))
    await signIn(first.id)
    await pulling

    await page.locator('.v-bottom-navigation').getByText('Home').click()
    await page.getByText(second.name, { exact: true }).click()
    await expect(title).toHaveText(second.name, { timeout: 10000 })
    const answered = page.waitForResponse((response) => response.url().includes(`configId=${first.id}`))
    expire()
    await answered
    await page.waitForTimeout(1000)
    await expect(title).toHaveText(second.name)
    await expect(page).toHaveURL(new RegExp(`/app/${second.id}$`))

    await page.goto(`/app/${first.id}`)
    await expect(page).toHaveURL(new RegExp(`/app/${first.id}/login$`), { timeout: 10000 })
    await page.goto(`/app/${second.id}`)
    await expect(title).toHaveText(second.name, { timeout: 10000 })
    await expect(page).toHaveURL(new RegExp(`/app/${second.id}$`))
  })
})
