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

import type { EntityDoc } from "@idpass/data-collect-core";
import { DEFAULT_DC_IDENTIFIER_TYPE } from "../config.js";
import type { Enrollment, EnrollmentCreate, EnrollmentUpdate } from "../types.js";
import {
  buildPushIdentifiers,
  normalizeDateOnly,
  normalizeOptionalString,
} from "./individualToPerson.js";

/**
 * Transform a DC enrollment `RecordDoc` into `POST /v1/enrollments` payload.
 */
export function recordToEnrollmentCreate(
  entity: EntityDoc,
  beneficiaryUuid: string,
  beneficiaryType: "person" | "group",
  identifierScheme: string,
  dcIdentifierType: string = DEFAULT_DC_IDENTIFIER_TYPE,
): EnrollmentCreate {
  const data = entity.data ?? {};
  const identifiers = buildPushIdentifiers(entity, identifierScheme, dcIdentifierType);

  const payload: EnrollmentCreate = {
    beneficiary_uuid: beneficiaryUuid,
    beneficiary_type: beneficiaryType,
    enrollment_status: normalizeOptionalString(data.enrollment_status) ?? "active",
    identifiers,
  };

  if (data.program_uuid !== undefined) {
    payload.program_uuid = normalizeOptionalString(data.program_uuid) ?? null;
  }
  if (data.program_uri !== undefined) {
    payload.program_uri = normalizeOptionalString(data.program_uri) ?? null;
  }
  if (data.enrollment_date !== undefined) {
    payload.enrollment_date = normalizeDateOnly(data.enrollment_date) ?? null;
  }
  if (data.exit_date !== undefined) {
    payload.exit_date = normalizeDateOnly(data.exit_date) ?? null;
  }
  if (data.exit_reason !== undefined) {
    payload.exit_reason = normalizeOptionalString(data.exit_reason) ?? null;
  }

  return payload;
}

/**
 * Transform a DC enrollment `RecordDoc` into `PATCH /v1/enrollments/{uuid}` payload.
 *
 * A program change made by UUID leaves the entity with the URI of the old
 * program. That URI is dropped so the registry takes the new program's URI.
 */
export function recordToEnrollmentUpdate(entity: EntityDoc, current?: Enrollment): EnrollmentUpdate {
  const data = entity.data ?? {};
  const patch: EnrollmentUpdate = {};

  if (data.program_uuid !== undefined) {
    patch.program_uuid = normalizeOptionalString(data.program_uuid) ?? null;
  }
  if (data.program_uri !== undefined) {
    patch.program_uri = normalizeOptionalString(data.program_uri) ?? null;
  }
  const status = normalizeOptionalString(data.enrollment_status);
  if (status) {
    patch.enrollment_status = status;
  }
  if (data.enrollment_date !== undefined) {
    patch.enrollment_date = normalizeDateOnly(data.enrollment_date) ?? null;
  }
  if (data.exit_date !== undefined) {
    patch.exit_date = normalizeDateOnly(data.exit_date) ?? null;
  }
  if (data.exit_reason !== undefined) {
    patch.exit_reason = normalizeOptionalString(data.exit_reason) ?? null;
  }

  const programChanged = !!patch.program_uuid && patch.program_uuid !== current?.program_uuid;
  if (current && programChanged && patch.program_uri === current.program_uri) {
    delete patch.program_uri;
  }

  return patch;
}
