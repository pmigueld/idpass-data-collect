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

type Schema = Record<string, unknown>

/** Every component in a definition, including those inside panels, columns, tables and tabs. */
function* walkComponents(node: unknown): Generator<Schema> {
  if (Array.isArray(node)) {
    for (const child of node) yield* walkComponents(child)
    return
  }
  if (!node || typeof node !== 'object') return
  const component = node as Schema
  yield component
  // A nested form never shows its own submit button, so it cannot submit the outer one.
  if (component.type === 'form') return
  yield* walkComponents(component.components)
  yield* walkComponents(component.columns)
  yield* walkComponents(component.rows)
}

/** Form.io submits by default when a button has no action. */
const isSubmitButton = ({ type, action }: Schema) =>
  type === 'button' && (!action || action === 'submit')

/** Whether people filling in this form would have no way to submit it. */
export function needsSubmitButton(schema: object): boolean {
  const { display, components } = schema as Schema
  // Form.io wizards bring their own navigation and submit buttons.
  if (display === 'wizard') return false
  return ![...walkComponents(components)].some(isSubmitButton)
}

/**
 * Returns a copy of the design that can be submitted. The mobile app renders a design as it is, so a
 * form without a submit button cannot be completed there. Use this before showing or saving a design.
 *
 * Form.io's own default (switched off in FormioBuilder) misses nested buttons and skips designs with
 * an `_id`. That id has no meaning in a collection program, so those designs get a button too.
 */
export function ensureSubmitButton<T extends object>(schema: T): T {
  const copy = JSON.parse(JSON.stringify(schema)) as T & { components?: unknown }
  if (!needsSubmitButton(copy)) return copy

  const components: unknown[] = Array.isArray(copy.components) ? copy.components : []
  const keys = new Set([...walkComponents(components)].map(({ key }) => key))
  let key = 'submit'
  for (let suffix = 2; keys.has(key); suffix++) key = `submit${suffix}`
  copy.components = [
    ...components,
    {
      type: 'button',
      label: 'Submit',
      key,
      size: 'md',
      block: false,
      action: 'submit',
      disableOnInvalid: true,
      theme: 'primary',
    },
  ]
  return copy
}
