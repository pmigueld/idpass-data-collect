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

const PHONE_PROFILES = [
  { name: 'small-360x640', width: 360, height: 640 },
  { name: 'medium-390x844', width: 390, height: 844 },
  { name: 'large-430x932', width: 430, height: 932 },
] as const

const LONG_NAME_TENANT_CONFIG = {
  ...TEST_TENANT_CONFIG,
  name: 'Emergency Cash Transfer & Livelihood Support Program 2026',
  description: 'Regional household registration and vulnerability assessment survey',
  entityForms: [
    {
      id: 'person',
      name: 'person',
      title: 'Household Head & Primary Beneficiary Registration',
      displayTemplate: 'Individual Beneficiary Registration & Eligibility Review',
      formio: {
        display: 'form',
        components: [
          {
            key: 'name',
            type: 'textfield',
            input: true,
            label: 'Name',
            validate: { required: true },
          },
          {
            key: 'submit',
            type: 'button',
            action: 'submit',
            label: 'Submit',
            input: true,
          },
        ],
      },
    },
  ],
}

async function waitForRouteTransition(page: Page) {
  await expect(
    page.locator('.slide-x-reverse-enter-active, .slide-x-reverse-leave-active'),
  ).toHaveCount(0, { timeout: 5000 })
}

async function assertNoHorizontalOverflow(page: Page) {
  await waitForRouteTransition(page)
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
}

async function assertFabClearsBottomNav(page: Page, fabSelector: string) {
  const fab = page.locator(fabSelector)
  const nav = page.locator('.v-bottom-navigation')
  await expect(fab).toBeVisible()
  await expect(nav).toBeVisible()

  const fabBox = await fab.boundingBox()
  const navBox = await nav.boundingBox()
  expect(fabBox).not.toBeNull()
  expect(navBox).not.toBeNull()

  // FAB bottom edge must sit strictly above the bottom navigation bar top edge
  expect(fabBox!.y + fabBox!.height).toBeLessThanOrEqual(navBox!.y)
}

async function assertContainedWithin(
  page: Page,
  childSelector: string,
  parentSelector: string,
) {
  const child = page.locator(childSelector).first()
  const parent = page.locator(parentSelector).first()
  await expect(child).toBeVisible()
  await expect(parent).toBeVisible()

  const childBox = await child.boundingBox()
  const parentBox = await parent.boundingBox()
  expect(childBox).not.toBeNull()
  expect(parentBox).not.toBeNull()

  expect(childBox!.x).toBeGreaterThanOrEqual(parentBox!.x - 1)
  expect(childBox!.x + childBox!.width).toBeLessThanOrEqual(parentBox!.x + parentBox!.width + 1)
  expect(childBox!.y).toBeGreaterThanOrEqual(parentBox!.y - 1)
  expect(childBox!.y + childBox!.height).toBeLessThanOrEqual(parentBox!.y + parentBox!.height + 1)
}

// Narrower than this and a long title degrades to a few characters per line
const MIN_TITLE_WIDTH = 160

async function assertUsableTitleWidth(page: Page, titleSelector: string) {
  const title = page.locator(titleSelector).first()
  await expect(title).toBeVisible({ timeout: 10000 })
  await waitForRouteTransition(page)
  const titleBox = await title.boundingBox()
  expect(titleBox).not.toBeNull()
  expect(titleBox!.width).toBeGreaterThanOrEqual(MIN_TITLE_WIDTH)
}

async function assertVisibleWithoutScrolling(page: Page, selector: string) {
  const target = page.locator(selector)
  await expect(target).toBeVisible({ timeout: 10000 })
  await waitForRouteTransition(page)
  const targetBox = await target.boundingBox()
  await expect(page.locator('.v-bottom-navigation')).toBeHidden()
  const headerBox = await page.getByRole('banner').boundingBox()
  expect(targetBox).not.toBeNull()
  expect(headerBox).not.toBeNull()
  expect(targetBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height)
  expect(targetBox!.y + targetBox!.height).toBeLessThanOrEqual(page.viewportSize()!.height)
}

for (const profile of PHONE_PROFILES) {
  test.describe(`Mobile layout audit (${profile.name})`, () => {
    test.use({ viewport: { width: profile.width, height: profile.height } })

    test.beforeEach(async ({ page }) => {
      await clearAppState(page)
    })

    test('HomeView empty state shows Add Program quick action with no horizontal overflow', async ({
      page,
    }) => {
      await page.goto('/')
      await expect(page.locator('.quick-action')).toBeVisible({ timeout: 10000 })
      await assertNoHorizontalOverflow(page)
    })

    test('HomeView hides duplicate Add Program bar when programs exist and FAB clears bottom nav', async ({
      page,
    }) => {
      await page.goto('/')
      await seedTenantConfig(page, LONG_NAME_TENANT_CONFIG)
      await page.reload()

      await expect(page.locator('.program-card')).toBeVisible({ timeout: 10000 })
      await expect(page.locator('.quick-action')).toHaveCount(0)

      await assertNoHorizontalOverflow(page)
      await assertFabClearsBottomNav(page, '.fab')
    })

    test('HomeView keeps the Add Program FAB when a search has no matches', async ({ page }) => {
      await page.goto('/')
      await seedTenantConfig(page, LONG_NAME_TENANT_CONFIG)
      await seedTenantConfig(page, {
        ...TEST_TENANT_CONFIG,
        id: 'e2e-second-app',
        name: 'Second Program',
      })
      await page.reload()

      await expect(page.locator('.program-card')).toHaveCount(2, { timeout: 10000 })
      await page.locator('.search-input').fill('no such program')
      await expect(page.locator('.program-card')).toHaveCount(0)
      await expect(page.locator('.empty-state-title')).toHaveText('No matches')

      await assertFabClearsBottomNav(page, '.fab')
      await expect(page.locator('.home')).toHaveCSS('padding-bottom', '80px')
    })

    test('AppView has compact header, contained actions, no overflow, and FAB clears bottom nav', async ({
      page,
    }) => {
      await loginAndNavigateToApp(page, LONG_NAME_TENANT_CONFIG)

      await expect(page.locator('[data-testid="app-metric-strip"]')).toBeVisible({
        timeout: 10000,
      })

      await assertNoHorizontalOverflow(page)
      await assertFabClearsBottomNav(page, '.app-view__fab')
      await assertContainedWithin(page, 'button:has-text("Sync")', '.app-header-card')
      await assertContainedWithin(page, 'button:has-text("Logout")', '.app-header-card')

      // Compact header card should stay well under 240px so content fits above the fold
      const headerBox = await page.locator('.app-header-card').boundingBox()
      expect(headerBox).not.toBeNull()
      expect(headerBox!.height).toBeLessThan(240)
    })

    test('EntityView, NewView, DetailView, and EditView keep headers usable with no horizontal overflow', async ({
      page,
    }) => {
      await loginAndNavigateToApp(page, LONG_NAME_TENANT_CONFIG)

      await page.goto(`/app/${TEST_APP_ID}/person`)
      await expect(page.locator('button[aria-label="New entry"]')).toBeVisible({ timeout: 10000 })
      await assertNoHorizontalOverflow(page)
      await assertContainedWithin(page, 'button[aria-label="New entry"]', '.v-card')
      await assertUsableTitleWidth(page, '.v-card .text-subtitle-1')
      await assertContainedWithin(page, '.v-card .chip-truncate', '.v-card')
      await assertContainedWithin(page, '.chip-truncate .text-truncate', '.chip-truncate')

      // Create a record to exercise DetailView layout and inline summary card
      await page.locator('button[aria-label="New entry"]').click()
      await page.waitForURL(`**/app/${TEST_APP_ID}/person/new`, { timeout: 10000 })
      await assertNoHorizontalOverflow(page)

      const nameInput = page.locator('input[name="data[name]"]')
      await assertUsableTitleWidth(page, '.form-title')
      await assertContainedWithin(page, '.form-type-chip', '.form-shell')
      await assertContainedWithin(page, '.form-type-chip .text-truncate', '.form-type-chip')
      await assertVisibleWithoutScrolling(page, 'input[name="data[name]"]')
      await nameInput.fill('Maria Elena Santos-Villanueva')
      await page.locator('button[type="submit"]').click()

      await page.waitForURL(`**/app/${TEST_APP_ID}/person`, { timeout: 10000 })
      await page.locator('.v-list-item').first().click()
      await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/detail`, { timeout: 10000 })

      await expect(page.locator('[data-testid="entity-summary-card"]')).toBeVisible({
        timeout: 10000,
      })
      await assertNoHorizontalOverflow(page)
      await assertContainedWithin(page, 'button[aria-label="Edit"]', '.v-card')
      await assertContainedWithin(page, 'button[aria-label="View JSON"]', '.v-card')

      await page.locator('button[aria-label="Edit"]').click()
      await page.waitForURL(`**/app/${TEST_APP_ID}/person/*/edit`, { timeout: 10000 })
      await assertUsableTitleWidth(page, '.form-title')
      await assertContainedWithin(page, '.form-type-chip', '.form-shell')
      await assertContainedWithin(page, '.form-type-chip .text-truncate', '.form-type-chip')
      await assertVisibleWithoutScrolling(page, 'input[name="data[name]"]')
      await assertNoHorizontalOverflow(page)
    })

    test('SettingsView and ToolsView have no horizontal overflow', async ({ page }) => {
      await page.goto('/settings')
      await expect(page.locator('.settings-title')).toBeVisible({ timeout: 10000 })
      await assertNoHorizontalOverflow(page)

      await page.goto('/tools')
      await expect(page.locator('.tools-title')).toBeVisible({ timeout: 10000 })
      await assertNoHorizontalOverflow(page)
    })
  })
}
