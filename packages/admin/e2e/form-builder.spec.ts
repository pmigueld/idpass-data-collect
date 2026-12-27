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
  canvasField,
  field,
  holdDatePicker,
  isSubmit,
  labels,
  openSavedForm,
  renameField,
  signIn,
  type Schema,
} from './helpers/formDesign'

const editorOf = (page: Page) => page.getByTestId('builder-json-editor')
const jsonOf = async (page: Page): Promise<Schema> => JSON.parse(await editorOf(page).inputValue())
const loading = (page: Page) => page.getByTestId('builder-loading')

test.describe('Submit button', () => {
  test('editing a form without one saves a form that the mobile app can submit', async ({
    page,
  }) => {
    const { saved, save } = await openSavedForm(page, {
      components: [field('name', 'Name'), field('village', 'Village')],
    })
    await renameField(page, canvasField(page, 'name'), 'Full name')

    await expect(canvasField(page, 'submit')).toHaveCount(1)
    await page.getByTestId('builder-mode-preview').click()
    await expect(page.locator('.formio-renderer-host button[type="submit"]')).toHaveCount(1)
    await page.getByTestId('builder-mode-json').click()
    const json = await jsonOf(page)
    expect(labels(json)).toEqual(['Full name', 'Village', 'Submit'])

    await save.click()
    await expect.poll(() => saved.length).toBe(1)
    expect(saved[0]).toEqual(json)

    await page.goto('/e2e/fixtures/mobile-form.html')
    await page.waitForFunction(() => 'renderDesign' in window)
    await page.evaluate(
      (design) => (window as unknown as { renderDesign(d: object): void }).renderDesign(design),
      saved[0],
    )
    await page.getByLabel('Full name').fill('Amina')
    await page.getByLabel('Village').fill('Kisumu')
    await page.getByRole('button', { name: 'Submit' }).click()
    await expect(page.locator('output')).toContainText('"name":"Amina","village":"Kisumu"')
  })

  test('a new wizard design is saved as it is shown', async ({ page }) => {
    await signIn(page)
    await page.goto('/programs/wizard/forms')
    await page
      .getByRole('button', { name: /Add Entity Form/i })
      .first()
      .click()
    await page
      .getByRole('button', { name: /Design Form/i })
      .first()
      .click()
    await expect(canvasField(page, 'submit')).toHaveCount(1)
    await page.getByTestId('builder-mode-json').click()
    const json = await jsonOf(page)
    expect(json.components.filter(isSubmit)).toHaveLength(1)
    await page.getByRole('button', { name: 'Save Form Design' }).click()
    await expect(page).toHaveURL(/\/wizard\/forms$/)
    await page.getByRole('button', { name: 'Edit Form Design' }).click()
    await page.getByTestId('builder-mode-json').click()
    expect(await jsonOf(page)).toEqual(json)
    const drafts = await page.evaluate(() => Object.values(localStorage))
    expect(drafts.some((draft) => draft.includes('"disableOnInvalid":true'))).toBe(true)
  })
})

test.describe('A design that loads slowly', () => {
  const initial = { components: [field('name', 'Name')] }
  const next = {
    components: [field('birthday', 'Birthday', 'datetime'), field('patient', 'Patient')],
  }

  test('blocks editing and saving until the latest JSON has loaded', async ({ page }) => {
    const picker = await holdDatePicker(page)
    const { saved, save } = await openSavedForm(page, initial)
    await expect(canvasField(page, 'name')).toBeVisible()
    await page.getByTestId('builder-mode-json').click()
    await editorOf(page).fill(JSON.stringify(next))
    await picker.requested()

    await expect(loading(page)).toBeVisible()
    await expect(save).toBeDisabled()
    for (const mode of ['design', 'preview', 'json']) {
      await expect(page.getByTestId('builder-mode-' + mode)).toBeDisabled()
    }
    await expect(page.locator('.formio-builder-host')).toHaveAttribute('inert', '')
    // The text can still be changed, and the latest version is the one that counts.
    next.components[1].label = 'Patient name'
    await editorOf(page).fill(JSON.stringify(next))
    await expect(save).toBeDisabled()

    picker.release()
    await expect(loading(page)).toHaveCount(0)
    await expect(save).toBeEnabled()
    await page.getByTestId('builder-mode-design').click()
    await expect(canvasField(page, 'birthday')).toBeVisible()
    const birthday = canvasField(page, 'birthday')
    await birthday.hover()
    await birthday.locator('[ref="removeComponent"]').click()
    await expect(birthday).toHaveCount(0)
    await page.getByTestId('builder-mode-json').click()
    expect(labels(await jsonOf(page))).toEqual(['Patient name', 'Submit'])
    await save.click()
    await expect.poll(() => saved.length).toBe(1)
    expect(labels(saved[0])).toEqual(['Patient name', 'Submit'])
  })

  test('blocks both ways to save in the program wizard', async ({ page }) => {
    const picker = await holdDatePicker(page)
    await signIn(page)
    await page.goto('/programs/wizard/forms')
    await page
      .getByRole('button', { name: /Add Entity Form/i })
      .first()
      .click()
    await page
      .getByRole('button', { name: /Design Form/i })
      .first()
      .click()
    await page.getByTestId('builder-mode-json').click()
    await editorOf(page).fill(JSON.stringify(next))
    await picker.requested()
    const save = page.getByRole('button', { name: 'Save Form Design' })
    await expect(save).toBeDisabled()
    await page.goBack()
    const saveAndExit = page.getByRole('button', { name: 'Save & Exit' })
    await expect(saveAndExit).toBeDisabled()
    picker.release()
    await expect(saveAndExit).toBeEnabled()
    await expect(save).toBeEnabled()
    await saveAndExit.click()
    await page.getByRole('button', { name: 'Edit Form Design' }).click()
    await expect(canvasField(page, 'patient')).toBeVisible()
  })

  test('returns to the last accepted design when it never finishes', async ({ page }) => {
    await page.clock.install()
    await holdDatePicker(page)
    const { saved, save } = await openSavedForm(page, initial)
    await expect(canvasField(page, 'name')).toBeVisible()
    await page.getByTestId('builder-mode-json').click()
    await editorOf(page).fill(JSON.stringify(next))
    await expect(save).toBeDisabled()
    await page.clock.fastForward(20_000)

    await expect(page.getByTestId('builder-json-error')).toContainText(
      'The last accepted design is unchanged.',
    )
    await expect(loading(page)).toHaveCount(0)
    await expect(save).toBeEnabled()
    await page.getByTestId('builder-mode-design').click()
    await renameField(page, canvasField(page, 'name'), 'Full name')
    await save.click()
    await expect.poll(() => saved.length).toBe(1)
    expect(labels(saved[0])).toEqual(['Full name', 'Submit'])
  })

  test('explains a saved form that cannot be opened and lets the user try again', async ({
    page,
  }) => {
    await page.clock.install()
    const picker = await holdDatePicker(page)
    const { save } = await openSavedForm(page, next)
    await picker.requested()
    await expect(save).toBeDisabled()
    await page.clock.fastForward(20_000)
    const error = page.getByTestId('builder-canvas-error')
    await expect(error).toContainText('The design is unchanged')
    await expect(save).toBeEnabled()
    picker.release()
    await error.getByRole('button', { name: 'Try again' }).click()
    await expect(canvasField(page, 'birthday')).toBeVisible()
    await expect(error).toHaveCount(0)
  })
})

test('changing display replaces the builder and keeps its extensions', async ({ page }) => {
  await page.goto('/e2e/fixtures/form-builders.html')
  const host = page.locator('#Alpha')
  const editor = host.getByTestId('builder-json-editor')
  const model = async () => JSON.parse((await host.locator('output').textContent())!) as Schema
  const accept = async (design: object) => {
    const updates = Number(await host.locator('output').getAttribute('data-updates'))
    await host.getByTestId('builder-mode-json').click()
    await editor.fill(JSON.stringify(design))
    await expect(host.locator('output')).toHaveAttribute('data-updates', String(updates + 1))
    await host.getByTestId('builder-mode-design').click()
  }
  const wizardPages = host.locator('.formio-builder-host .wizard-page-label')
  const name = host.locator('.formarea .builder-component').filter({
    has: page.locator('.formio-component-name'),
  })
  const pageOf = (key: string) => ({
    type: 'panel',
    key,
    title: key,
    components: [field(key === 'one' ? 'name' : 'other', key)],
  })

  await accept({ display: 'wizard', components: [pageOf('one'), pageOf('two')] })
  await expect(wizardPages.filter({ hasText: 'two' })).toBeVisible()
  await expect(host.locator('.formarea .formio-component-other')).toHaveCount(0)
  expect((await model()).components.some(isSubmit)).toBe(false)

  await accept({ display: 'form', components: [field('name', 'Name')] })
  await expect(wizardPages).toHaveCount(0)
  await expect(host.locator('.formio-builder-host .formbuilder')).toHaveCount(1)
  await name.hover()
  await name.locator('[ref="editComponent"]').click()
  const dialog = page.locator('.formio-dialog')
  await expect(dialog.getByText('Alpha metadata', { exact: true })).toBeVisible()
  await dialog.locator('input[name="data[label]"]').fill('Full name')
  await dialog.locator('[ref="saveButton"]').click()
  await expect(dialog).toHaveCount(0)
  expect(await model()).toMatchObject({ display: 'form' })
  expect(labels(await model())).toEqual(['Full name', 'Submit'])
})

test('a keyboard move is saved in the new order', async ({ page }) => {
  const { saved, save } = await openSavedForm(page, {
    properties: { keyboardBuilder: true },
    components: [field('first', 'First'), field('second', 'Second'), field('third', 'Third')],
  })
  const first = canvasField(page, 'first')
  await first.hover()
  await first.locator('[ref="moveComponent"]').click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await save.click()
  await expect.poll(() => saved.length).toBe(1)
  expect(labels(saved[0])).toEqual(['Second', 'First', 'Third', 'Submit'])
  // The compact definition, not the one with every Form.io default filled in.
  expect(saved[0].components[1]).toEqual({ ...field('first', 'First'), tableView: true })
})

test('leaving the editor closes an open settings dialog', async ({ page }) => {
  await page.goto('/e2e/fixtures/form-builders.html')
  const host = page.locator('#Alpha')
  const component = host.locator('.formarea .builder-component').first()
  await component.hover()
  await component.locator('[ref="editComponent"]').click()
  await expect(page.locator('.formio-dialog')).toBeVisible()
  // The dialog covers the page, as it does when someone uses the browser's back button.
  await page.getByRole('button', { name: 'Unmount Alpha' }).dispatchEvent('click')
  await expect(host.locator('.formio-builder-host')).toHaveCount(0)
  await expect(page.locator('.formio-dialog')).toHaveCount(0)
  await expect(page.locator('body')).not.toHaveClass(/modal-open/)
  await expect(host.locator('output')).toHaveAttribute('data-updates', '0')
})
