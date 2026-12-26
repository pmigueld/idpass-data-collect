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
import type { Group, Identifier } from "../types";
import { MOCK_SYNC_USER_ID } from "./personToFormSubmission";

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
 * Transform a mock-registry `Group` / `Household` into a DC `FormSubmission`.
 *
 * Emits canonical PublicSchema keys (`name`, `group_type`, `formation_date`,
 * `address`, `member_count`). Honors `fieldMappings` when configured.
 */
export function groupToFormSubmission(
  group: Group,
  _identifierScheme: string,
  _identifierType: string,
  existingEntityGuid?: string,
  fieldMappings?: Record<string, string>,
): FormSubmission | null {
  if (!group.uuid) {
    return null;
  }

  const externalId = group.uuid;

  const data: Record<string, unknown> = {
    entityName: "group",
    name: group.name,
  };

  setField(data, "group_type", group.group_type, fieldMappings);
  setField(data, "formation_date", group.formation_date, fieldMappings);
  setField(data, "address", group.address, fieldMappings);
  if (group.member_count !== undefined) {
    data.member_count = group.member_count;
  }

  const realIdentifiers = (group.identifiers ?? []).filter(
    (id): id is Identifier =>
      !!id && id.identifier_type !== "system_id" && !!id.identifier_value,
  );
  if (realIdentifiers.length > 0) {
    data.identifiers = realIdentifiers;
  }

  if (group.memberships && group.memberships.length > 0) {
    data.memberships = group.memberships;
  }

  data.externalId = externalId;

  const entityGuid = existingEntityGuid ?? uuidv4();

  return {
    guid: uuidv4(),
    entityGuid,
    type: existingEntityGuid ? "update-group" : "create-group",
    data,
    timestamp: group.updated_at ?? new Date().toISOString(),
    userId: MOCK_SYNC_USER_ID,
    syncLevel: SyncLevel.EXTERNAL,
  };
}
