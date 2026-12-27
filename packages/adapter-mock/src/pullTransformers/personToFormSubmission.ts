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
import { withUtcZone } from "../timestamps.js";
import type { Identifier, Person } from "../types.js";

/**
 * User ID recorded on sync-originated form submissions.
 */
export const MOCK_SYNC_USER_ID = "mock-registry-sync";

/**
 * Normalize gender to ISO 5218 numeric codes (`"0" | "1" | "2" | "9"`),
 * passing through custom `urn:` values unchanged.
 */
const GENDER_TO_ISO_5218: Record<string, string> = {
  "0": "0",
  "1": "1",
  "2": "2",
  "9": "9",
  unknown: "0",
  male: "1",
  m: "1",
  female: "2",
  f: "2",
  other: "9",
};

function normalizeGenderToIso5218(gender: string): string {
  return GENDER_TO_ISO_5218[gender.toLowerCase()] ?? gender;
}

/**
 * Copy a registry field into event data. Event data is merged into the entity,
 * so `null` and empty lists have to be copied to clear a value. Only a field
 * that the registry left out is skipped.
 */
export function setField(
  data: Record<string, unknown>,
  canonicalKey: string,
  value: unknown,
  fieldMappings?: Record<string, string>,
): void {
  if (value === undefined) return;
  data[canonicalKey] = value;
  const mappedKey = fieldMappings?.[canonicalKey];
  if (mappedKey && mappedKey !== canonicalKey) {
    data[mappedKey] = value;
  }
}

/** Identifiers for downstream consumers, without the server-assigned `system_id`. */
export function realIdentifiers(identifiers: Identifier[] | null | undefined): Identifier[] | undefined {
  if (identifiers === undefined) return undefined;
  return (identifiers ?? []).filter((id) => !!id && id.identifier_type !== "system_id" && !!id.identifier_value);
}

/**
 * Transform a mock-registry `Person` into a DC `FormSubmission`.
 *
 * Emits canonical PublicSchema keys (`given_name`, `family_name`,
 * `preferred_name`, `date_of_birth`, `gender` ISO 5218, `nationality`,
 * `marital_status`, `address`, `identity_documents`) plus `name` for DC display
 * compatibility. Honors `fieldMappings` when configured.
 */
export function personToFormSubmission(
  person: Person,
  existingEntityGuid?: string,
  fieldMappings?: Record<string, string>,
): FormSubmission | null {
  if (!person.uuid) {
    return null;
  }

  const externalId = person.uuid;

  const data: Record<string, unknown> = {
    entityName: "individual",
  };

  setField(data, "given_name", person.given_name, fieldMappings);
  setField(data, "family_name", person.family_name, fieldMappings);
  setField(data, "preferred_name", person.preferred_name, fieldMappings);
  setField(data, "given_name_at_birth", person.given_name_at_birth, fieldMappings);
  setField(data, "family_name_at_birth", person.family_name_at_birth, fieldMappings);

  if (person.name !== undefined || person.given_name !== undefined || person.family_name !== undefined) {
    // The fallback matches what core calls an individual without a name.
    data.name =
      person.name || [person.given_name, person.family_name].filter(Boolean).join(" ") || "Unnamed Individual";
  }

  setField(data, "date_of_birth", person.date_of_birth, fieldMappings);
  setField(data, "gender", person.gender ? normalizeGenderToIso5218(person.gender) : person.gender, fieldMappings);
  setField(data, "nationality", person.nationality, fieldMappings);
  setField(data, "marital_status", person.marital_status, fieldMappings);
  setField(data, "contact_phone", person.contact_phone, fieldMappings);
  setField(data, "contact_email", person.contact_email, fieldMappings);
  setField(data, "address", person.address, fieldMappings);

  setField(data, "identifiers", realIdentifiers(person.identifiers));
  setField(data, "identity_documents", person.identity_documents);

  data.externalId = externalId;

  const entityGuid = existingEntityGuid ?? uuidv4();

  return {
    guid: uuidv4(),
    entityGuid,
    type: existingEntityGuid ? "update-individual" : "create-individual",
    data,
    timestamp: person.updated_at ? withUtcZone(person.updated_at) : new Date().toISOString(),
    userId: MOCK_SYNC_USER_ID,
    syncLevel: SyncLevel.EXTERNAL,
  };
}
