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
} from './helpers/mocks'

const PHONE_PROFILES = [
  { name: 'small-360x640', width: 360, height: 640 },
  { name: 'medium-390x844', width: 390, height: 844 },
  { name: 'large-430x932', width: 430, height: 932 },
] as const

async function assertNoHorizontalOverflow(page: Page) {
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

for (const profile of PHONE_PROFILES) {
  test.describe(`Mobile layout audit (${profile.name})`, () => {
    test.use({ viewport: { width: profile.width, height: profile.height } })

    test.beforeEach(async ({ page }) => {
      await clearAppState(page)
    })

    test('HomeView hides duplicate Add Program bar when programs exist and FAB clears bottom nav', async ({
      page,
    }) => {
      await page.goto('/')
      await seedTenantConfig(page)
      await page.reload()

      await expect(page.locator('.program-card')).toBeVisible({ timeout: 10000 })
      await expect(page.locator('.quick-action')).toHaveCount(0)

      await assertNoHorizontalOverflow(page)
      await assertFabClearsBottomNav(page, '.fab')
    })

    test('AppView has compact top chrome, no horizontal overflow, and FAB clears bottom nav', async ({
      page,
    }) => {
      await loginAndNavigateToApp(page)

      await expect(page.locator('[data-testid="app-metric-strip"]')).toBeVisible({
        timeout: 10000,
      })

      await assertNoHorizontalOverflow(page)
      await assertFabClearsBottomNav(page, '.app-view__fab')

      // Compact header card should stay well under 240px so content fits above the fold
      const headerBox = await page.locator('.app-header-card').boundingBox()
      expect(headerBox).not.toBeNull()
      expect(headerBox!.height).toBeLessThan(240)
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
