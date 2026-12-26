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

import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import AdapterConfigFields from '../AdapterConfigFields.vue'

describe('AdapterConfigFields', () => {
  it('renders submitVia select field with direct and change-request options for openspp-v2-adapter', () => {
    const wrapper = mount(AdapterConfigFields, {
      props: {
        adapterType: 'openspp-v2-adapter',
        modelValue: {},
      },
    })

    const selects = wrapper.findAllComponents({ name: 'v-select' })
    const submitViaSelect = selects.find((s) => s.props('label') === 'Submission Mode')
    expect(submitViaSelect).toBeDefined()
    expect(submitViaSelect!.props('items')).toEqual([
      { value: 'direct', label: 'Direct API' },
      { value: 'change-request', label: 'Change Request (approval workflow)' },
    ])
    expect(submitViaSelect!.props('modelValue')).toBe('direct')
  })
})
