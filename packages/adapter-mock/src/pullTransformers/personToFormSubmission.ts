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
import type { Identifier, Person } from "../types";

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

function setField(
  data: Record<string, unknown>,
  canonicalKey: string,
  value: unknown,
  fieldMappings?: Record<string, string>,
): void {
  if (value === undefined || value === null) return;
  data[canonicalKey] = value;
  const mappedKey = fieldMappings?.[canonicalKey];
  if (mappedKey && mappedKey !== canonicalKey) {
    data[mappedKey] = value;
  }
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
  _identifierScheme: string,
  _identifierType: string,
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

  const computedName =
    person.name ||
    [person.given_name, person.family_name].filter(Boolean).join(" ") ||
    undefined;
  if (computedName) {
    data.name = computedName;
  }

  setField(data, "date_of_birth", person.date_of_birth, fieldMappings);
  if (person.gender) {
    setField(data, "gender", normalizeGenderToIso5218(person.gender), fieldMappings);
  }
  setField(data, "nationality", person.nationality, fieldMappings);
  setField(data, "marital_status", person.marital_status, fieldMappings);
  setField(data, "contact_phone", person.contact_phone, fieldMappings);
  setField(data, "contact_email", person.contact_email, fieldMappings);
  setField(data, "address", person.address, fieldMappings);

  // Preserve non-system_id identifiers so downstream consumers can see them.
  const realIdentifiers = (person.identifiers ?? []).filter(
    (id): id is Identifier =>
      !!id && id.identifier_type !== "system_id" && !!id.identifier_value,
  );
  if (realIdentifiers.length > 0) {
    data.identifiers = realIdentifiers;
  }

  if (person.identity_documents && person.identity_documents.length > 0) {
    data.identity_documents = person.identity_documents;
  }

  data.externalId = externalId;

  const entityGuid = existingEntityGuid ?? uuidv4();

  return {
    guid: uuidv4(),
    entityGuid,
    type: existingEntityGuid ? "update-individual" : "create-individual",
    data,
    timestamp: person.updated_at ?? new Date().toISOString(),
    userId: MOCK_SYNC_USER_ID,
    syncLevel: SyncLevel.EXTERNAL,
  };
}
