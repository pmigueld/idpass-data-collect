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

/**
 * @module ScopeResolver
 *
 * Pure resolver that combines a tenant `SyncScopePolicy` with a per-user
 * `SyncScopeOverride` into an `EffectiveScope`, plus a deterministic SHA-256
 * hash over the canonical JSON form of that scope.
 *
 * NOTE: This module imports Node's `crypto` (`createHash`). It is intended for
 * server-side use (backend `/pull` request path). Clients only read the hash
 * string from the server response — they MUST NOT import this module into
 * mobile/browser bundle paths or it will fail at bundle/runtime.
 */

import { createHash } from "crypto";
import type {
  SyncScopePolicy,
  SyncScopeOverride,
  EffectiveScope,
  EffectiveTimeWindow,
  ScopeEntityType,
  TimeWindow,
} from "../interfaces/scope";

const SCOPE_SCHEMA_VERSION = 1 as const;

/**
 * Combine tenant policy and per-user override into an effective scope. Each
 * dimension is intersected — the override can only narrow, never widen, the
 * tenant default. A `null` (or missing) dimension means unbounded.
 */
export function resolveEffectiveScope(
  tenant: SyncScopePolicy | undefined,
  override: SyncScopeOverride | undefined,
): EffectiveScope {
  return {
    areaIds: intersectStringArray(tenant?.areaIds, override?.areaIds),
    entityTypes: intersectEntityTypes(tenant?.entityTypes, override?.entityTypes),
    timeWindow: intersectTimeWindow(tenant?.timeWindow, override?.timeWindow),
    schemaVersion: SCOPE_SCHEMA_VERSION,
  };
}

/**
 * Intersect a tenant default time window with a per-user override so the
 * override can only narrow, never widen, the tenant default:
 * - Both `rolling`: keep `Math.min(tenant.days, override.days)`.
 * - Both `fixed`: keep the later ISO floor (narrower window).
 * - Mixed (`rolling` + `fixed`): return a deterministic `compound` window whose
 *   effective floor is evaluated at request time as `max(rollingFloor, fixedFloor)`.
 */
export function intersectTimeWindow(
  tenant: TimeWindow | null | undefined,
  override: TimeWindow | null | undefined,
): EffectiveTimeWindow | null {
  if (tenant == null && override == null) return null;
  if (tenant == null) return override ?? null;
  if (override == null) return tenant;

  if (tenant.type === "rolling" && override.type === "rolling") {
    return { type: "rolling", days: Math.min(tenant.days, override.days) };
  }

  if (tenant.type === "fixed" && override.type === "fixed") {
    const tenantMs = Date.parse(tenant.floor);
    const overrideMs = Date.parse(override.floor);
    const laterFloor =
      !Number.isNaN(tenantMs) && !Number.isNaN(overrideMs)
        ? tenantMs >= overrideMs
          ? tenant.floor
          : override.floor
        : tenant.floor >= override.floor
          ? tenant.floor
          : override.floor;
    return { type: "fixed", floor: laterFloor };
  }

  const rolling = tenant.type === "rolling" ? tenant : override;
  const fixed = tenant.type === "fixed" ? tenant : override;
  return {
    type: "compound",
    rollingDays: (rolling as Extract<TimeWindow, { type: "rolling" }>).days,
    fixedFloor: (fixed as Extract<TimeWindow, { type: "fixed" }>).floor,
  };
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Resolve an {@link EffectiveTimeWindow} to a concrete lower-bound `Date` at
 * request time (`now`). Returns `null` when unbounded or when any timestamp
 * input is malformed (`NaN`).
 */
export function resolveTimeWindowFloor(
  tw: EffectiveTimeWindow | null | undefined,
  now: Date = new Date(),
): Date | null {
  if (tw == null) return null;
  const nowMs = now.getTime();
  if (Number.isNaN(nowMs)) return null;
  if (tw.type === "rolling") {
    if (!Number.isFinite(tw.days) || tw.days <= 0) return null;
    return new Date(nowMs - tw.days * MS_PER_DAY);
  }
  if (tw.type === "fixed") {
    const fixedMs = Date.parse(tw.floor);
    return Number.isNaN(fixedMs) ? null : new Date(fixedMs);
  }
  if (!Number.isFinite(tw.rollingDays) || tw.rollingDays <= 0) return null;
  const fixedFloorMs = Date.parse(tw.fixedFloor);
  if (Number.isNaN(fixedFloorMs)) return null;
  const rollingFloorMs = nowMs - tw.rollingDays * MS_PER_DAY;
  return new Date(Math.max(rollingFloorMs, fixedFloorMs));
}

function intersectStringArray(
  tenant: string[] | null | undefined,
  override: string[] | null | undefined,
): string[] | null {
  if (tenant == null && override == null) return null;
  if (tenant == null) return [...(override ?? [])].sort();
  if (override == null) return [...tenant].sort();
  const set = new Set(tenant);
  return override.filter((x) => set.has(x)).sort();
}

function intersectEntityTypes(
  tenant: ScopeEntityType[] | null | undefined,
  override: ScopeEntityType[] | null | undefined,
): ScopeEntityType[] | null {
  if (tenant == null && override == null) return null;
  if (tenant == null) return [...(override ?? [])].sort();
  if (override == null) return [...tenant].sort();
  const set = new Set(tenant);
  return override.filter((x) => set.has(x)).sort();
}

/**
 * Read-only shape accepted by {@link computeScopeHash}. The hash function only
 * reads its input, so callers may pass a `readonly` (e.g. `as const`) form.
 */
export type ReadonlyEffectiveScope = {
  readonly areaIds: readonly string[] | null;
  readonly entityTypes: readonly ScopeEntityType[] | null;
  readonly timeWindow: EffectiveScope["timeWindow"];
  readonly schemaVersion: 1;
};

/**
 * SHA-256 over the canonical JSON serialization of an effective scope. The
 * `schemaVersion` is included so that a future schema bump invalidates old
 * hashes deterministically. Output: `sha256:<64-hex>`.
 */
export function computeScopeHash(scope: ReadonlyEffectiveScope): string {
  const canonical = canonicalize({
    areaIds: scope.areaIds,
    entityTypes: scope.entityTypes,
    timeWindow: scope.timeWindow,
    schemaVersion: scope.schemaVersion,
  });
  const digest = createHash("sha256").update(canonical).digest("hex");
  return `sha256:${digest}`;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
}

// ---------------------------------------------------------------------------
// Pure /push scope validation (Phase 3)
// ---------------------------------------------------------------------------

/**
 * Outcome of {@link validateEventScope}. `unknown_entity` is reserved for
 * non-create events whose `entityGuid` cannot be resolved by the caller — the
 * validator cannot prove scope membership, so we deny by default.
 */
export type ScopeValidationResult =
  | { ok: true }
  | { ok: false; reason: "out_of_scope" | "unknown_entity" };

/**
 * Reference shape returned by the caller-supplied entity lookup. Mirrors the
 * minimum surface the validator needs: kind of entity + its current `area_id`.
 *
 * `type` widens beyond `ScopeEntityType` to include `"record"` so callers can
 * surface generic projections that were never intended to be scope-filtered;
 * v1 rejects any such entity when the scope constrains entity types.
 */
export interface EntityScopeRef {
  type: "individual" | "group" | "record";
  areaId: string | null;
  createdAt?: string | null;
}

/**
 * Pure server-side validator for inbound `/push` events. The caller is
 * responsible for resolving entity references through whatever store it owns
 * (Postgres, IndexedDB, in-memory map). The validator only inspects the event
 * payload and the {@link EntityScopeRef} returned by `lookup`.
 *
 * Rules (see `docs/superpowers/specs/2026-04-28-bounded-sync-scope-design.md` §7
 * and Phase 3 plan):
 *
 * - Unbounded scope (`areaIds === null && entityTypes === null && timeWindow === null`) → always ok.
 * - `create-individual` / `create-group`: derive type from event-name suffix,
 *   read `data.area_id` from the payload only.
 * - All other event types: defer to `lookup(entityGuid)`. If `lookup` returns
 *   `undefined`, return `unknown_entity` — we cannot prove scope membership.
 *   `update-*` events that carry a new `data.area_id` must check BOTH the
 *   stored area and the incoming area: a scoped client must not be able to
 *   move an entity in or out of its scope.
 * - `areaIds` set + event resolves to no `area_id` → `out_of_scope`.
 * - `entityTypes` set + entity is `"record"` (or any non-listed type) →
 *   `out_of_scope`.
 * - `timeWindow` set + event timestamp (or looked-up entity `createdAt`) is
 *   before the resolved floor → `out_of_scope`.
 */
export function validateEventScope(
  event: { type: string; entityGuid: string; data: Record<string, unknown>; timestamp?: string },
  scope: EffectiveScope,
  lookup: (guid: string) => EntityScopeRef | undefined,
  now?: Date,
): ScopeValidationResult {
  if (scope.areaIds === null && scope.entityTypes === null && scope.timeWindow === null) {
    return { ok: true };
  }

  const eventAreaIdRaw = event.data?.area_id;
  const eventAreaId = typeof eventAreaIdRaw === "string" ? eventAreaIdRaw : null;

  let entityType: EntityScopeRef["type"];
  // Areas to check against scope.areaIds. For create events this is just the
  // event payload's area_id. For update-* it can be a 2-tuple (current + new).
  // For other event classes (add/remove-member, delete, custom) it is the
  // looked-up entity's area_id only.
  let areasToCheck: (string | null)[];
  let entityCreatedAt: string | null | undefined;

  if (event.type.endsWith("-individual") && event.type.startsWith("create-")) {
    entityType = "individual";
    areasToCheck = [eventAreaId];
  } else if (event.type.endsWith("-group") && event.type.startsWith("create-")) {
    entityType = "group";
    areasToCheck = [eventAreaId];
  } else {
    const ref = lookup(event.entityGuid);
    if (!ref) {
      return { ok: false, reason: "unknown_entity" };
    }
    entityType = ref.type;
    entityCreatedAt = ref.createdAt;
    // For update-* events that carry a new area_id, we must validate BOTH
    // the existing area (so an out-of-scope entity cannot be moved in) and
    // the incoming area (so an in-scope entity cannot be moved out via a
    // scoped client). For non-update events the payload area_id is ignored.
    const isUpdate = event.type.startsWith("update-");
    if (isUpdate && eventAreaId !== null) {
      areasToCheck = [ref.areaId, eventAreaId];
    } else {
      areasToCheck = [ref.areaId];
    }
  }

  // areaIds dimension
  if (scope.areaIds !== null) {
    const allowed = new Set(scope.areaIds);
    for (const a of areasToCheck) {
      if (a === null || !allowed.has(a)) {
        return { ok: false, reason: "out_of_scope" };
      }
    }
  }

  // entityTypes dimension
  if (scope.entityTypes !== null) {
    if (entityType === "record") {
      return { ok: false, reason: "out_of_scope" };
    }
    const allowedTypes = new Set<EntityScopeRef["type"]>(scope.entityTypes);
    if (!allowedTypes.has(entityType)) {
      return { ok: false, reason: "out_of_scope" };
    }
  }

  // timeWindow dimension (fail closed on malformed floor or timestamps)
  if (scope.timeWindow !== null) {
    const floor = resolveTimeWindowFloor(scope.timeWindow, now);
    if (floor === null) {
      return { ok: false, reason: "out_of_scope" };
    }
    const floorMs = floor.getTime();
    if (typeof event.timestamp === "string" && event.timestamp.length > 0) {
      const eventMs = Date.parse(event.timestamp);
      if (Number.isNaN(eventMs) || eventMs < floorMs) {
        return { ok: false, reason: "out_of_scope" };
      }
    }
    if (typeof entityCreatedAt === "string" && entityCreatedAt.length > 0) {
      const createdMs = Date.parse(entityCreatedAt);
      if (Number.isNaN(createdMs) || createdMs < floorMs) {
        return { ok: false, reason: "out_of_scope" };
      }
    }
  }

  return { ok: true };
}
