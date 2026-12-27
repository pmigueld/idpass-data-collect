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
import { DEFAULT_DC_IDENTIFIER_TYPE, safeDcIdentifierType } from "../config.js";
import type { Identifier, IdentityDocument, PersonCreate, PersonUpdate } from "../types.js";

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
 * First value that is present, where `null` counts as present. The canonical
 * field comes first, so clearing it is not undone by an older alias.
 */
export function firstDefined(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined);
}

/**
 * Normalize optional string fields from Form.io: empty/whitespace strings
 * become `null` so the server doesn't reject them with HTTP 422.
 */
export function normalizeOptionalString(val: unknown): string | null | undefined {
  if (val === undefined) return undefined;
  if (val === null) return null;
  if (typeof val !== "string") return String(val);
  const trimmed = val.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Normalize Form.io datetime values (`YYYY-MM-DDTHH:mm:ss...`) to ISO date
 * (`YYYY-MM-DD`), turning empty strings into `null`.
 */
export function normalizeDateOnly(val: unknown): string | null | undefined {
  const s = normalizeOptionalString(val);
  if (s === undefined || s === null) return s;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return match ? match[1] : s;
}

/**
 * Map a DC gender value (ISO 5218 code or text label) to the ISO 5218 code
 * the mock server expects. Empty strings become `null`.
 */
function mapGender(gender: unknown): string | null | undefined {
  const s = normalizeOptionalString(gender);
  if (s === undefined || s === null) return s;
  return GENDER_TO_CODE[s.toLowerCase()] ?? s;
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
  const safeDcType = safeDcIdentifierType(dcIdentifierType);

  const seen = new Set<string>();
  const identifiers: Identifier[] = [];

  const pushUnique = (id: Identifier) => {
    if (!id.identifier_type || !id.identifier_value) return;
    if (id.identifier_type === "system_id") return; // reserved by server
    // This type links a registry record to a local entity, so it only ever names this one.
    if (id.identifier_type === safeDcType && id.identifier_value !== entity.guid) return;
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
 * Identity documents entered on an individual, normalized for comparison and
 * sending. A document needs a type and an identifier to exist in the registry;
 * `incomplete` counts the ones that lack either. Rows left blank in a form are
 * ignored.
 */
export function toPushDocuments(
  entity: EntityDoc,
  identifierScheme: string,
): { documents: IdentityDocument[]; incomplete: number } {
  const rows = Array.isArray(entity.data?.identity_documents)
    ? (entity.data.identity_documents as (IdentityDocument | null)[])
    : [];
  const documents: IdentityDocument[] = [];
  let incomplete = 0;
  for (const row of rows) {
    const type = normalizeOptionalString(row?.document_type);
    const identifierType = normalizeOptionalString(row?.identifier?.identifier_type);
    const identifierValue = normalizeOptionalString(row?.identifier?.identifier_value);
    const lifecycle = {
      issuing_authority: normalizeOptionalString(row?.issuing_authority),
      issuing_jurisdiction: normalizeOptionalString(row?.issuing_jurisdiction),
      issue_date: normalizeDateOnly(row?.issue_date),
      expiry_date: normalizeDateOnly(row?.expiry_date),
    };
    if (type && identifierType && identifierValue) {
      documents.push({
        document_type: type,
        ...lifecycle,
        identifier: {
          identifier_type: identifierType,
          identifier_value: identifierValue,
          identifier_scheme_id: row?.identifier?.identifier_scheme_id || identifierScheme,
          identifier_scheme_name: row?.identifier?.identifier_scheme_name,
        },
      });
    } else if ([type, identifierType, identifierValue, ...Object.values(lifecycle)].some(Boolean)) {
      incomplete++;
    }
  }
  return { documents, incomplete };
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
    given_name: normalizeOptionalString(firstDefined(data.given_name, data.firstName, data.first_name)) ?? null,
    family_name: normalizeOptionalString(firstDefined(data.family_name, data.lastName, data.last_name)) ?? null,
    date_of_birth: normalizeDateOnly(firstDefined(data.date_of_birth, data.dateOfBirth)) ?? null,
    gender: mapGender(data.gender) ?? null,
    identifiers,
  };

  if (data.preferred_name !== undefined) payload.preferred_name = normalizeOptionalString(data.preferred_name) ?? null;
  if (data.given_name_at_birth !== undefined) payload.given_name_at_birth = normalizeOptionalString(data.given_name_at_birth) ?? null;
  if (data.family_name_at_birth !== undefined) payload.family_name_at_birth = normalizeOptionalString(data.family_name_at_birth) ?? null;
  if (data.nationality !== undefined) payload.nationality = normalizeOptionalString(data.nationality) ?? null;
  if (data.marital_status !== undefined) payload.marital_status = normalizeOptionalString(data.marital_status) ?? null;
  if (data.contact_phone !== undefined) payload.contact_phone = normalizeOptionalString(data.contact_phone) ?? null;
  if (data.contact_email !== undefined) payload.contact_email = normalizeOptionalString(data.contact_email) ?? null;
  if (data.address !== undefined) {
    payload.address = typeof data.address === "string"
      ? (normalizeOptionalString(data.address) ?? null)
      : (data.address as Record<string, unknown> | null);
  }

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
    patch.given_name = normalizeOptionalString(firstDefined(data.given_name, data.firstName, data.first_name)) ?? null;
  }
  if (data.family_name !== undefined || data.lastName !== undefined || data.last_name !== undefined) {
    patch.family_name = normalizeOptionalString(firstDefined(data.family_name, data.lastName, data.last_name)) ?? null;
  }
  if (data.preferred_name !== undefined) {
    patch.preferred_name = normalizeOptionalString(data.preferred_name) ?? null;
  }
  if (data.given_name_at_birth !== undefined) {
    patch.given_name_at_birth = normalizeOptionalString(data.given_name_at_birth) ?? null;
  }
  if (data.family_name_at_birth !== undefined) {
    patch.family_name_at_birth = normalizeOptionalString(data.family_name_at_birth) ?? null;
  }
  if (data.date_of_birth !== undefined || data.dateOfBirth !== undefined) {
    patch.date_of_birth = normalizeDateOnly(firstDefined(data.date_of_birth, data.dateOfBirth)) ?? null;
  }
  if (data.gender !== undefined) {
    const mapped = mapGender(data.gender);
    if (mapped !== undefined) {
      patch.gender = mapped;
    }
  }
  if (data.nationality !== undefined) {
    patch.nationality = normalizeOptionalString(data.nationality) ?? null;
  }
  if (data.marital_status !== undefined) {
    patch.marital_status = normalizeOptionalString(data.marital_status) ?? null;
  }
  if (data.contact_phone !== undefined) {
    patch.contact_phone = normalizeOptionalString(data.contact_phone) ?? null;
  }
  if (data.contact_email !== undefined) {
    patch.contact_email = normalizeOptionalString(data.contact_email) ?? null;
  }
  if (data.address !== undefined) {
    patch.address = typeof data.address === "string"
      ? (normalizeOptionalString(data.address) ?? null)
      : (data.address as Record<string, unknown> | null);
  }

  return patch;
}
