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

import { SyncLevel, type FormSubmission } from "@idpass/data-collect-core";
import { v4 as uuidv4 } from "uuid";
import type { Enrollment, Identifier } from "../types";
import { MOCK_SYNC_USER_ID } from "./personToFormSubmission";

/**
 * Transform a mock-registry `Enrollment` into a DC `FormSubmission` targeting
 * `EntityType.Record` (`create-record` / `update-record`).
 */
export function enrollmentToFormSubmission(
  enrollment: Enrollment,
  parentEntityGuid?: string,
  existingEntityGuid?: string,
): FormSubmission | null {
  if (!enrollment.uuid) {
    return null;
  }

  const data: Record<string, unknown> = {
    entityName: "enrollment",
    name: enrollment.program_uri || `Enrollment ${enrollment.uuid.slice(0, 8)}`,
    beneficiary_uuid: enrollment.beneficiary_uuid,
    beneficiary_type: enrollment.beneficiary_type,
    enrollment_status: enrollment.enrollment_status,
    externalId: enrollment.uuid,
  };

  if (parentEntityGuid) {
    data.parentId = parentEntityGuid;
  }
  if (enrollment.program_uuid) {
    data.program_uuid = enrollment.program_uuid;
  }
  if (enrollment.program_uri) {
    data.program_uri = enrollment.program_uri;
  }
  if (enrollment.enrollment_date) {
    data.enrollment_date = enrollment.enrollment_date;
  }
  if (enrollment.exit_date) {
    data.exit_date = enrollment.exit_date;
  }
  if (enrollment.exit_reason) {
    data.exit_reason = enrollment.exit_reason;
  }

  const realIdentifiers = (enrollment.identifiers ?? []).filter(
    (id): id is Identifier =>
      !!id && id.identifier_type !== "system_id" && !!id.identifier_value,
  );
  if (realIdentifiers.length > 0) {
    data.identifiers = realIdentifiers;
  }

  const entityGuid = existingEntityGuid ?? uuidv4();

  return {
    guid: uuidv4(),
    entityGuid,
    type: existingEntityGuid ? "update-record" : "create-record",
    data,
    timestamp: enrollment.updated_at ?? new Date().toISOString(),
    userId: MOCK_SYNC_USER_ID,
    syncLevel: SyncLevel.EXTERNAL,
  };
}
