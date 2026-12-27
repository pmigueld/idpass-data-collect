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

import { createRequire } from 'module'
import { expect, type Locator, type Page } from '@playwright/test'

export type Schema = Record<string, unknown> & { components: Record<string, unknown>[] }

export const field = (key: string, label: string, type = 'textfield') => ({
  type,
  key,
  label,
  input: true,
})

export const isSubmit = (component: Record<string, unknown>) =>
  component.type === 'button' && (!component.action || component.action === 'submit')

export const labels = (schema: Schema) => schema.components.map(({ label }) => label)

export async function signIn(page: Page) {
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url')
  const token = [
    encode({ alg: 'HS256', typ: 'JWT' }),
    encode({
      id: 'admin-1',
      email: 'admin@datacollect.lan',
      role: 'ADMIN',
      tenantIds: ['demo'],
      exp: Math.floor(Date.now() / 1000) + 60 * 60,
    }),
    'signature-not-verified',
  ].join('.')
  await page.addInitScript((value) => localStorage.setItem('token', value), token)
  await page.route('**/api/users/refresh', (route) => route.fulfill({ json: { token } }))
}

/** Opens a saved form at its edit route. `saved` collects the designs sent to the server. */
export async function openSavedForm(page: Page, formio: object) {
  const saved: Schema[] = []
  await signIn(page)
  await page.route('**/api/apps/demo', async (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postData() ?? ''
      saved.push(
        JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1)).entityForms[0].formio,
      )
      return route.fulfill({ json: { status: 'success' } })
    }
    return route.fulfill({
      json: {
        id: 'demo',
        name: 'Demo',
        version: '1',
        entityForms: [{ id: 'person', name: 'person', title: 'Person', formio }],
      },
    })
  })
  // A script that a test holds back would also hold back the page's load event.
  await page.goto('/collection-programs/demo/forms/0/edit', { waitUntil: 'domcontentloaded' })
  return { saved, save: page.getByRole('button', { name: 'Save', exact: true }) }
}

/** Serves the date picker script that Form.io requests for date fields, once released. */
export async function holdDatePicker(page: Page) {
  const require = createRequire(new URL('../../../mobile/package.json', import.meta.url))
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  let requests = 0
  await page.route(/\/flatpickr-formio\/.*flatpickr\.min\.(js|css)$/, async (route) => {
    if (route.request().url().endsWith('.css')) {
      return route.fulfill({ contentType: 'text/css', body: '' })
    }
    requests++
    await released
    await route
      .fulfill({ contentType: 'text/javascript', path: require.resolve('flatpickr-formio') })
      .catch(() => {})
  })
  return { release, requested: () => expect.poll(() => requests).toBeGreaterThan(0) }
}

/** The canvas entry of one field, by its key. */
export const canvasField = (page: Page, key: string) =>
  page
    .locator('.formarea .builder-component')
    .filter({ has: page.locator(`.formio-component-${key}`) })

export async function renameField(page: Page, component: Locator, label: string) {
  await component.hover()
  await component.locator('[ref="editComponent"]').first().click()
  const dialog = page.locator('.formio-dialog')
  await dialog.locator('input[name="data[label]"]').fill(label)
  await dialog.locator('[ref="saveButton"]').click()
  await expect(dialog).toHaveCount(0)
}
