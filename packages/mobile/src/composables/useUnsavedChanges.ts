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

import type { Ref } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import cloneDeep from 'lodash/cloneDeep'
import unset from 'lodash/unset'

/** The parts of a rendered Form.io form that hold its answers. */
interface RenderedForm {
  submission: { data: Record<string, unknown> }
  everyComponent: (
    visit: (field: { type: string; path: string; component: { calculateValue?: unknown } }) => void
  ) => void
}

/** The form's current answers, without the buttons and calculated values nobody fills in. */
const readAnswers = (form: RenderedForm): string => {
  const answers = cloneDeep(form.submission.data)
  form.everyComponent(({ type, path, component }) => {
    if (type === 'button' || component.calculateValue) unset(answers, path)
  })
  return JSON.stringify(answers, (_key, value) =>
    value === null || value === '' ? undefined : value
  )
}

/**
 * Asks before the user leaves a form with changes that were not saved, whether
 * for another page or for another record on the same route.
 *
 * Loading a record, defaults, and calculated values also change a form, so the
 * answers are compared with how they were just before the user first touched it.
 */
export function useUnsavedChanges(isSubmitting: Ref<boolean>) {
  let form: RenderedForm | null = null
  let untouched: string | null = null
  let isModified = false
  let isLoadingRecord = false

  const onUserInput = () => {
    if (form) untouched ??= readAnswers(form)
  }

  const hasUnsavedChanges = () =>
    isModified || (form !== null && untouched !== null && readAnswers(form) !== untouched)

  const confirmLeaving = () =>
    isSubmitting.value ||
    !hasUnsavedChanges() ||
    window.confirm('You have unsaved changes. Leave without saving?')

  onBeforeRouteLeave(confirmLeaving)
  onBeforeRouteUpdate((to, from) => to.path === from.path || confirmLeaving())

  return {
    /** Bind to `FormioWrapper`. */
    formListeners: {
      onFormReady: (rendered: RenderedForm) => {
        form = rendered
        untouched = null
      },
      onBeforeSetSubmission: () => {
        isLoadingRecord = true
      },
      onChange: () => {
        // Form.io settles a stored record in its first change, which can follow an early tap.
        if (isLoadingRecord && form && untouched !== null) untouched = readAnswers(form)
        isLoadingRecord = false
      },
      // Also covers changes outside the answers, like verifying one that already matched.
      onComponentChange: (changed?: { flags?: { modified?: boolean } }) => {
        if (changed?.flags?.modified) isModified = true
      },
      onPointerdownCapture: onUserInput,
      onKeydownCapture: onUserInput,
      onInputCapture: onUserInput,
      onChangeCapture: onUserInput,
      onClickCapture: onUserInput,
    },
  }
}
