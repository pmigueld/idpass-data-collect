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
  TEST_TENANT_CONFIG,
  clearAppState,
  mockAuthApis,
  mockSyncApis,
  seedTenantConfig,
} from './helpers/mocks'

const PROGRAMS = [
  { id: 'e2e-program-a', name: 'Program A' },
  { id: 'e2e-program-b', name: 'Program B' },
]
const [PROGRAM_A, PROGRAM_B] = PROGRAMS

const [personForm] = TEST_TENANT_CONFIG.entityForms
const FORM = {
  ...personForm,
  formio: {
    ...personForm.formio,
    components: [
      ...personForm.formio.components,
      { key: 'submit', type: 'button', input: true, label: 'Submit', action: 'submit' },
    ],
  },
}

const login = async (page: Page, appId: string) => {
  await page.goto(`/app/${appId}/login`)
  await page.fill('input[type="email"]', 'test@example.com')
  await page.fill('input[type="password"]', 'password123')
  await page.click('button[type="submit"]')
  await page.locator('button:has-text("Sync")').waitFor({ state: 'visible', timeout: 15000 })
}

/** In-app navigation: a reload would rebuild the program state. */
const goTo = (page: Page, path: string, state: Record<string, unknown> = {}) =>
  page.evaluate(
    ([target, historyState]) => {
      const root = document.querySelector('#app') as unknown as {
        __vue_app__: {
          config: { globalProperties: { $router: { push: (to: unknown) => Promise<unknown> } } }
        }
      }
      const { $router } = root.__vue_app__.config.globalProperties
      return $router.push({ path: target, state: historyState }).then(() => undefined)
    },
    [path, state] as const,
  )

const goHome = async (page: Page) => {
  await goTo(page, '/')
  await expect(page.locator('.program-card')).toHaveCount(PROGRAMS.length)
}

const openProgram = async (page: Page, name: string) => {
  await page.locator('.program-card').filter({ hasText: name }).click()
  await page.locator('button:has-text("Sync")').waitFor({ state: 'visible', timeout: 15000 })
}

const addPerson = async (page: Page, appId: string, name: string) => {
  await goTo(page, `/app/${appId}/person/new`)
  await page.fill('input[name="data[name]"]', name)
  await page.getByRole('button', { name: 'Submit' }).click()
  await page.waitForURL(`**/app/${appId}/person`)
}

/** Names of the records stored on the device for one program. */
const storedNames = (page: Page, appId: string) =>
  page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(`entityStore_${id}`)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const storeName = Array.from(db.objectStoreNames).find((name) => name !== 'potentialDuplicates')!
    const rows = await new Promise<{ modified: { data: { name: string } } }[]>((resolve, reject) => {
      const request = db.transaction(storeName).objectStore(storeName).getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    db.close()
    return rows.map((row) => row.modified.data.name).sort()
  }, appId)

test.describe('Several programs on one device', () => {
  test.beforeEach(async ({ page }) => {
    await clearAppState(page)
    await mockAuthApis(page)
    await mockSyncApis(page)
    for (const program of PROGRAMS) {
      await seedTenantConfig(page, { ...TEST_TENANT_CONFIG, entityForms: [FORM], ...program })
    }
    await login(page, PROGRAM_B.id)
    await addPerson(page, PROGRAM_B.id, 'Bea')
    await login(page, PROGRAM_A.id)
    await addPerson(page, PROGRAM_A.id, 'Ana')
  })

  test('reopening a program lists and saves its own records', async ({ page }) => {
    await goHome(page)
    await expect(
      page.locator('.program-card').filter({ hasText: PROGRAM_B.name }),
    ).toContainText('1')
    await openProgram(page, PROGRAM_A.name)

    await expect(page.getByText('Ana').first()).toBeVisible()
    await expect(page.getByText('Bea')).toHaveCount(0)

    await goHome(page)
    await openProgram(page, PROGRAM_A.name)
    await addPerson(page, PROGRAM_A.id, 'Abe')

    expect(await storedNames(page, PROGRAM_A.id)).toEqual(['Abe', 'Ana'])
    expect(await storedNames(page, PROGRAM_B.id)).toEqual(['Bea'])
  })

  test('switching between programs shows the records of each', async ({ page }) => {
    await goHome(page)
    await openProgram(page, PROGRAM_B.name)
    await expect(page.getByText('Bea').first()).toBeVisible()
    await expect(page.getByText('Ana')).toHaveCount(0)

    await goHome(page)
    await openProgram(page, PROGRAM_A.name)
    await expect(page.getByText('Ana').first()).toBeVisible()
    await expect(page.getByText('Bea')).toHaveCount(0)
  })

  test('saving a verified identity goes to the chosen program only', async ({ page }) => {
    await goTo(page, '/claim169-identity', {
      verifiedIdentity: JSON.stringify({
        isVerified: true,
        isExpired: false,
        identity: { id: 'subject-1', fullName: 'Cleo' },
        cwt: {},
      }),
    })
    await page.getByRole('button', { name: 'Save to Records' }).click()
    await page.locator('.v-dialog .v-list-item').filter({ hasText: PROGRAM_B.name }).click()
    await expect(page.getByRole('button', { name: 'Saved' })).toBeVisible()

    await goHome(page)
    await openProgram(page, PROGRAM_A.name)
    await addPerson(page, PROGRAM_A.id, 'Abe')

    expect(await storedNames(page, PROGRAM_A.id)).toEqual(['Abe', 'Ana'])
    expect(await storedNames(page, PROGRAM_B.id)).toEqual(['Bea', 'Cleo'])
  })
})
