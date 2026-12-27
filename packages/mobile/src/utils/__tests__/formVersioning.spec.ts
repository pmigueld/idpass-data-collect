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

import { describe, it, expect, vi } from 'vitest'
import { TenantAppSchema } from '@/schemas/tenantApp.schema'
import { mergeEntityFormHistory, type EntityForm } from '@/utils/formIoUtils'
import { resolveEntityForm } from '@idpass/data-collect-core'

vi.unmock('@idpass/data-collect-core')

describe('Mobile form config versioning', () => {
  it('TenantAppSchema is at version 4 with entityFormHistory property', () => {
    expect(TenantAppSchema.version).toBe(4)
    expect(TenantAppSchema.properties.entityFormHistory).toBeDefined()
  })

  it('mergeEntityFormHistory preserves prior form versions and dedupes by (name, version)', () => {
    const v1: EntityForm = {
      name: 'individual',
      title: 'Individual',
      displayTemplate: 'Individual',
      version: '1.0.0+11111111',
      formio: { components: [{ key: 'firstName' }] },
    }
    const v2: EntityForm = {
      name: 'individual',
      title: 'Individual',
      displayTemplate: 'Individual',
      version: '1.0.1+22222222',
      formio: { components: [{ key: 'firstName' }, { key: 'lastName' }] },
    }

    const merged = mergeEntityFormHistory([v1], [], [v1, v2])
    expect(merged).toHaveLength(2)
    expect(merged.map((f) => f.version)).toEqual(['1.0.0+11111111', '1.0.1+22222222'])
  })

  it('mergeEntityFormHistory leaves out versions that are still active', () => {
    const form = (name: string, version: string): EntityForm => ({
      name,
      title: name,
      displayTemplate: name,
      version,
    })
    const individual = form('individual', '1.0.0+11111111')
    const visitV1 = form('visit', '1.0.0+22222222')
    const visitV2 = form('visit', '1.0.1+33333333')

    // Only the visit form changed; then the program goes back to its first version.
    expect(mergeEntityFormHistory([individual, visitV1], [], [visitV1], [individual, visitV2])).toEqual([visitV1])
    expect(mergeEntityFormHistory([individual, visitV2], [visitV1], [visitV2], [individual, visitV1])).toEqual([visitV2])
  })

  it('resolves v1 vs v2 entities of the same form type', () => {
    const active: EntityForm[] = [
      {
        name: 'individual',
        title: 'Individual',
        displayTemplate: 'Individual',
        version: '2.0.0+bbbb2222',
        formio: { components: [{ key: 'fullName' }] },
      },
    ]
    const history: EntityForm[] = [
      {
        name: 'individual',
        title: 'Individual',
        displayTemplate: 'Individual',
        version: '1.0.0+aaaa1111',
        formio: { components: [{ key: 'firstName' }] },
      },
    ]

    const resolvedV1 = resolveEntityForm(active, history, 'individual', '1.0.0+aaaa1111')
    const resolvedV2 = resolveEntityForm(active, history, 'individual', '2.0.0+bbbb2222')
    const resolvedLegacy = resolveEntityForm(active, history, 'individual', undefined)

    expect(resolvedV1?.version).toBe('1.0.0+aaaa1111')
    expect(resolvedV2?.version).toBe('2.0.0+bbbb2222')
    expect(resolvedLegacy?.version).toBe('2.0.0+bbbb2222')
  })
})
