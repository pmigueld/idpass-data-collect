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

const TENANT_ID = 'demo'

function makeFakeJwt(): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      id: 'admin-1',
      email: 'admin@datacollect.lan',
      role: 'ADMIN',
      tenantIds: [TENANT_ID],
      exp: Math.floor(Date.now() / 1000) + 60 * 60,
    }),
  ).toString('base64url')
  return `${header}.${payload}.signature-not-verified`
}

async function seedAuth(page: Page) {
  await page.addInitScript((token) => {
    localStorage.setItem('token', token)
  }, makeFakeJwt())
}

async function mockApi(page: Page) {
  // The wizard form-design path does not hit the backend, but the auth store
  // can opportunistically refresh — short-circuit any such call so the test
  // does not depend on a running server.
  await page.route('**/api/users/refresh', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ token: makeFakeJwt() }),
    })
  })
}

test.describe('FormioBuilder migration smoke', () => {
  test.beforeEach(async ({ page }) => {
    await seedAuth(page)
    await mockApi(page)
  })

  test('wizard form-design route mounts FormioBuilder (no iframe, palette renders)', async ({
    page,
  }) => {
    // Enter the wizard at the Forms step. The router's `beforeEach`
    // initialises a fresh client-side draft on entry.
    await page.goto('/programs/wizard/forms')

    // Empty-state: a single "Add Entity Form" button is rendered. Use the
    // accessible name rather than a CSS path — Vuetify markup is verbose.
    await page.getByRole('button', { name: /Add Entity Form/i }).first().click()

    // Once a form exists, the per-card "Design Form" CTA is the entry point
    // to FormDesigner.vue at /programs/wizard/forms/0/design.
    await page.getByRole('button', { name: /Design Form/i }).first().click()
    await expect(page).toHaveURL(/\/programs\/wizard\/forms\/0\/design$/)

    // (a) No legacy iframe — the migration removed the bridge to
    // `public/formio-builder.html`.
    expect(await page.locator('iframe[src*="formio-builder.html"]').count()).toBe(0)

    // (b) The Vue wrapper's mount host is present and visible.
    await expect(page.locator('.formio-builder-host')).toBeVisible()

    // (c) Form.io actually loaded and mounted: the palette wrapper renders
    // inside the builder DOM. This is the strongest single signal that
    // @formio/js was imported, CSS injected, and `Formio.builder(...)`
    // resolved successfully.
    await expect(page.locator('.formcomponents').first()).toBeVisible()
  })
})

test.describe('Form.io builder extensions', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/e2e/fixtures/form-builders.html')
    await expect(page.locator('.formio-builder-host .formarea')).toHaveCount(2)
  })

  test('edit dialogs keep the owning builder’s tabs, options and templates after a sibling unmounts', async ({ page }) => {
    async function checkDialog(id: string) {
      const field = page.locator('#' + id + ' .formarea .builder-component').first()
      await field.hover()
      await field.locator('[ref="editComponent"]').click()
      const dialog = page.locator('.formio-dialog')
      await dialog.getByText(id + ' metadata', { exact: true }).click()
      await expect(dialog.getByText('Program ' + id, { exact: true })).toBeVisible()
      await dialog.getByText('Inji Verification', { exact: true }).click()
      await dialog.getByRole('combobox').click()
      await expect(dialog.getByText('credential-' + id, { exact: true }).filter({ visible: true })).toBeVisible()
      await dialog.locator('[ref="cancelButton"]').click()
      await expect(dialog).toHaveCount(0)
    }
    await checkDialog('Alpha')
    await checkDialog('Beta')
    await page.getByRole('button', { name: 'Unmount Beta' }).click()
    await expect(page.locator('#Beta .formio-builder-host')).toHaveCount(0)
    await checkDialog('Alpha')
  })

  test('the owning validator guards a real settings save and only the saved schema reaches the parent', async ({ page }) => {
    const host = page.locator('#Alpha')
    const field = host.locator('.formarea .builder-component').first()
    await field.hover()
    await field.locator('[ref="editComponent"]').click()
    const dialog = page.locator('.formio-dialog')
    await dialog.getByText('Alpha metadata', { exact: true }).click()
    const program = dialog.getByRole('textbox', { name: 'Program Alpha' })
    await program.fill('Beta')
    await dialog.locator('[ref="saveButton"]').click()
    await expect(dialog.getByText('Expected Alpha', { exact: true }).first()).toBeVisible()
    await expect(host.locator('output')).toHaveAttribute('data-updates', '0')
    await program.fill('Alpha')
    await dialog.locator('[ref="saveButton"]').click()
    await expect(dialog).toHaveCount(0)
    await expect(host.locator('output')).toHaveAttribute('data-updates', '1')
    await expect(host.locator('output')).toContainText('"program":"Alpha"')
    await expect(page.locator('#Beta output')).toHaveAttribute('data-updates', '0')
  })

  test('a delayed change cannot overwrite the accepted JSON, canvas or preview', async ({ page }) => {
    const host = page.locator('#Alpha')
    const accepted = {
      components: [
        { type: 'textfield', key: 'name', label: 'Accepted', input: true },
        { type: 'button', key: 'submit', label: 'Submit', action: 'submit', input: true },
      ],
    }
    const model = host.locator('output')
    const editor = host.getByTestId('builder-json-editor')
    await host.getByTestId('builder-mode-json').click()
    await editor.fill(JSON.stringify(accepted))
    await expect(model).toHaveText(JSON.stringify(accepted))
    await editor.evaluate(async (element) => {
      const input = element as HTMLTextAreaElement
      input.value = JSON.stringify({ components: [{ type: 'textfield', key: 'name', label: 'Stale' }] })
      input.dispatchEvent(new Event('input', { bubbles: true }))
      // Let the design start to load, then invalidate its input before it finishes.
      await Promise.resolve()
      input.value = '{'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await expect(host.getByTestId('builder-json-error')).toBeVisible()
    await expect(editor).toHaveValue('{')
    await host.getByTestId('builder-mode-design').click()
    await expect(host.locator('.formarea label')).toHaveText('Accepted')
    await host.getByTestId('builder-mode-preview').click()
    await expect(host.locator('.formio-renderer-host label')).toHaveText('Accepted')
    await host.getByTestId('builder-preview-mobile').click()
    await expect(host.getByTestId('builder-preview-pane')).toHaveClass(/--mobile/)
    await host.getByTestId('builder-mode-json').click()
    await expect(editor).toHaveValue(JSON.stringify(accepted, null, 2))
    await expect(model).toHaveText(JSON.stringify(accepted))
    await expect(model).toHaveAttribute('data-updates', '1')
  })

  test('search opens collapsed matches, restores their state and hides empty groups', async ({ page }) => {
    const host = page.locator('#Alpha')
    const search = host.getByTestId('builder-palette-search')
    const panels = host.locator('.form-builder-panel:visible')
    const date = host.locator('.formcomponent').filter({ hasText: 'Date / Time' })
    await expect(panels).toHaveCount(2)
    await expect(date).toBeHidden()
    await search.fill('date')
    await expect(date).toBeVisible()
    await expect(panels).toHaveCount(1)
    await expect(page.locator('#Beta .form-builder-panel:visible')).toHaveCount(2)
    await search.clear()
    await expect(date).toBeHidden()
    await expect(panels).toHaveCount(2)
    await expect(panels.filter({ hasText: 'No Matches Found' })).toHaveCount(0)
  })
})
