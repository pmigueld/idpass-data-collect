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
import type { GroupCreate, GroupUpdate } from "../types.js";
import {
  buildPushIdentifiers,
  firstDefined,
  normalizeDateOnly,
  normalizeOptionalString,
} from "./individualToPerson.js";

const DEFAULT_GROUP_TYPE = "household";

/**
 * Transform a DC group entity into the payload shape for `POST /v1/groups`.
 */
export function groupToGroupCreate(
  entity: EntityDoc,
  identifierScheme: string,
  dcIdentifierType: string = DEFAULT_DC_IDENTIFIER_TYPE,
): GroupCreate {
  const data = entity.data ?? {};
  const identifiers = buildPushIdentifiers(entity, identifierScheme, dcIdentifierType);

  const name =
    (data.name as string | undefined) ??
    (data.groupName as string | undefined) ??
    (data.group_name as string | undefined) ??
    (entity.name as string | undefined) ??
    "";

  const payload: GroupCreate = {
    name,
    group_type:
      normalizeOptionalString(firstDefined(data.group_type, data.groupType)) ??
      DEFAULT_GROUP_TYPE,
    identifiers,
  };

  if (data.formation_date !== undefined) {
    payload.formation_date = normalizeDateOnly(data.formation_date) ?? null;
  }
  if (data.address !== undefined) {
    payload.address = typeof data.address === "string"
      ? (normalizeOptionalString(data.address) ?? null)
      : (data.address as Record<string, unknown> | null);
  }

  return payload;
}

/**
 * Transform a DC group entity into the payload shape for `PATCH /v1/groups/{uuid}`.
 */
export function groupToGroupUpdate(entity: EntityDoc): GroupUpdate {
  const data = entity.data ?? {};
  const patch: GroupUpdate = {};

  const newName = normalizeOptionalString(data.name ?? data.groupName ?? data.group_name);
  if (newName) {
    patch.name = newName;
  }

  const newType = normalizeOptionalString(firstDefined(data.group_type, data.groupType));
  if (newType) {
    patch.group_type = newType;
  }

  if (data.formation_date !== undefined) {
    patch.formation_date = normalizeDateOnly(data.formation_date) ?? null;
  }
  if (data.address !== undefined) {
    patch.address = typeof data.address === "string"
      ? (normalizeOptionalString(data.address) ?? null)
      : (data.address as Record<string, unknown> | null);
  }

  return patch;
}
