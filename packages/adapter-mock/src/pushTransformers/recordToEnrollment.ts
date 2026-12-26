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
import { DEFAULT_DC_IDENTIFIER_TYPE } from "../config";
import type { EnrollmentCreate, EnrollmentUpdate } from "../types";
import { buildPushIdentifiers } from "./individualToPerson";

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
    enrollment_status: (data.enrollment_status as string | undefined) ?? "active",
    identifiers,
  };

  if (data.program_uuid !== undefined) {
    payload.program_uuid = data.program_uuid as string | null;
  }
  if (data.program_uri !== undefined) {
    payload.program_uri = data.program_uri as string | null;
  }
  if (data.enrollment_date !== undefined) {
    payload.enrollment_date = data.enrollment_date as string | null;
  }
  if (data.exit_date !== undefined) {
    payload.exit_date = data.exit_date as string | null;
  }
  if (data.exit_reason !== undefined) {
    payload.exit_reason = data.exit_reason as string | null;
  }

  return payload;
}

/**
 * Transform a DC enrollment `RecordDoc` into `PATCH /v1/enrollments/{uuid}` payload.
 */
export function recordToEnrollmentUpdate(entity: EntityDoc): EnrollmentUpdate {
  const data = entity.data ?? {};
  const patch: EnrollmentUpdate = {};

  if (data.program_uuid !== undefined) {
    patch.program_uuid = data.program_uuid as string | null;
  }
  if (data.program_uri !== undefined) {
    patch.program_uri = data.program_uri as string | null;
  }
  if (data.enrollment_status !== undefined) {
    patch.enrollment_status = String(data.enrollment_status);
  }
  if (data.enrollment_date !== undefined) {
    patch.enrollment_date = data.enrollment_date as string | null;
  }
  if (data.exit_date !== undefined) {
    patch.exit_date = data.exit_date as string | null;
  }
  if (data.exit_reason !== undefined) {
    patch.exit_reason = data.exit_reason as string | null;
  }

  return patch;
}
