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
import type { Identifier, PersonCreate, PersonUpdate } from "../types";

/** DC gender (ISO 5218 or human label) → ISO 5218 numeric code. */
const GENDER_TO_CODE: Record<string, string> = {
  "0": "0",
  "1": "1",
  "2": "2",
  "9": "9",
  male: "1",
  m: "1",
  female: "2",
  f: "2",
  other: "9",
  unknown: "0",
};

/**
 * Map a DC gender value (ISO 5218 code or text label) to the ISO 5218 code
 * the mock server expects. Unknown values (e.g. `urn:` URIs) pass through.
 */
function mapGender(gender: unknown): string | undefined {
  if (typeof gender !== "string" || gender === "") return undefined;
  return GENDER_TO_CODE[gender.toLowerCase()] ?? gender;
}

/**
 * Collect non-`system_id` identifiers for a pushed entity, always including
 * DataCollect's `entity.guid` under `dcIdentifierType` (default `"dc_guid"`).
 */
export function buildPushIdentifiers(
  entity: EntityDoc,
  identifierScheme: string,
  dcIdentifierType: string = DEFAULT_DC_IDENTIFIER_TYPE,
): Identifier[] {
  const safeDcType =
    dcIdentifierType && dcIdentifierType !== "system_id"
      ? dcIdentifierType
      : DEFAULT_DC_IDENTIFIER_TYPE;

  const seen = new Set<string>();
  const identifiers: Identifier[] = [];

  const pushUnique = (id: Identifier) => {
    if (!id.identifier_type || !id.identifier_value) return;
    if (id.identifier_type === "system_id") return; // reserved by server
    const key = `${id.identifier_scheme_id}|${id.identifier_type}|${id.identifier_value}`;
    if (seen.has(key)) return;
    seen.add(key);
    identifiers.push(id);
  };

  pushUnique({
    identifier_type: safeDcType,
    identifier_value: entity.guid,
    identifier_scheme_id: identifierScheme,
    identifier_scheme_name: "DataCollect GUID",
  });

  // Forward structured EntityDoc.identifiers (IdentifierRecord[])
  if (Array.isArray(entity.identifiers)) {
    for (const rec of entity.identifiers) {
      if (!rec || !rec.type || !rec.value) continue;
      pushUnique({
        identifier_type: rec.type,
        identifier_value: rec.value,
        identifier_scheme_id: identifierScheme,
      });
    }
  }

  // Forward any identifiers stored on entity.data.identifiers
  const data = entity.data ?? {};
  const userIdentifiers = Array.isArray(data.identifiers)
    ? (data.identifiers as Identifier[])
    : [];
  for (const id of userIdentifiers) {
    if (!id || !id.identifier_type || !id.identifier_value) continue;
    pushUnique({
      identifier_type: id.identifier_type,
      identifier_value: id.identifier_value,
      identifier_scheme_id: id.identifier_scheme_id ?? identifierScheme,
      identifier_scheme_name: id.identifier_scheme_name,
    });
  }

  return identifiers;
}

/**
 * Transform a DC individual entity into the payload shape for
 * `POST /v1/persons`. Attaches a `dc_guid` (never `system_id`) identifier
 * holding the DC entity guid so the server can round-trip the record.
 */
export function individualToPersonCreate(
  entity: EntityDoc,
  identifierScheme: string,
  dcIdentifierType: string = DEFAULT_DC_IDENTIFIER_TYPE,
): PersonCreate {
  const data = entity.data ?? {};
  const identifiers = buildPushIdentifiers(entity, identifierScheme, dcIdentifierType);

  const payload: PersonCreate = {
    given_name: (data.given_name ?? data.firstName ?? data.first_name ?? null) as
      | string
      | null,
    family_name: (data.family_name ?? data.lastName ?? data.last_name ?? null) as
      | string
      | null,
    date_of_birth: (data.date_of_birth ?? data.dateOfBirth ?? null) as string | null,
    gender: mapGender(data.gender) ?? null,
    identifiers,
  };

  if (data.preferred_name !== undefined) payload.preferred_name = data.preferred_name as string | null;
  if (data.given_name_at_birth !== undefined) payload.given_name_at_birth = data.given_name_at_birth as string | null;
  if (data.family_name_at_birth !== undefined) payload.family_name_at_birth = data.family_name_at_birth as string | null;
  if (data.nationality !== undefined) payload.nationality = data.nationality as string | null;
  if (data.marital_status !== undefined) payload.marital_status = data.marital_status as string | null;
  if (data.contact_phone !== undefined) payload.contact_phone = data.contact_phone as string | null;
  if (data.contact_email !== undefined) payload.contact_email = data.contact_email as string | null;
  if (data.address !== undefined) payload.address = data.address as Record<string, unknown> | string | null;

  return payload;
}

/**
 * Transform a DC individual entity into the payload shape for
 * `PATCH /v1/persons/{uuid}`. Only mutable fields are returned; identifiers
 * are managed via dedicated endpoints.
 */
export function individualToPersonUpdate(entity: EntityDoc): PersonUpdate {
  const data = entity.data ?? {};
  const patch: PersonUpdate = {};

  if (data.given_name !== undefined || data.firstName !== undefined || data.first_name !== undefined) {
    patch.given_name = (data.given_name ?? data.firstName ?? data.first_name) as
      | string
      | null;
  }
  if (data.family_name !== undefined || data.lastName !== undefined || data.last_name !== undefined) {
    patch.family_name = (data.family_name ?? data.lastName ?? data.last_name) as
      | string
      | null;
  }
  if (data.preferred_name !== undefined) {
    patch.preferred_name = data.preferred_name as string | null;
  }
  if (data.given_name_at_birth !== undefined) {
    patch.given_name_at_birth = data.given_name_at_birth as string | null;
  }
  if (data.family_name_at_birth !== undefined) {
    patch.family_name_at_birth = data.family_name_at_birth as string | null;
  }
  if (data.date_of_birth !== undefined || data.dateOfBirth !== undefined) {
    patch.date_of_birth = (data.date_of_birth ?? data.dateOfBirth) as string | null;
  }
  if (data.gender !== undefined) {
    const mapped = mapGender(data.gender);
    if (mapped !== undefined) {
      patch.gender = mapped;
    }
  }
  if (data.nationality !== undefined) {
    patch.nationality = data.nationality as string | null;
  }
  if (data.marital_status !== undefined) {
    patch.marital_status = data.marital_status as string | null;
  }
  if (data.contact_phone !== undefined) {
    patch.contact_phone = data.contact_phone as string | null;
  }
  if (data.contact_email !== undefined) {
    patch.contact_email = data.contact_email as string | null;
  }
  if (data.address !== undefined) {
    patch.address = data.address as Record<string, unknown> | string | null;
  }

  return patch;
}
