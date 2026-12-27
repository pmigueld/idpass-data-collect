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

import {
  resolveEffectiveScope,
  intersectTimeWindow,
  resolveTimeWindowFloor,
  computeScopeHash,
  validateEventScope,
} from "../ScopeResolver";
import type { SyncScopePolicy, SyncScopeOverride } from "../../interfaces/scope";

describe("resolveEffectiveScope", () => {
  test("missing tenant policy returns unbounded scope", () => {
    const r = resolveEffectiveScope(undefined, undefined);
    expect(r).toEqual({ areaIds: null, entityTypes: null, timeWindow: null, schemaVersion: 1 });
  });

  test("tenant areaIds without override are propagated", () => {
    const tenant: SyncScopePolicy = { areaIds: ["A1", "A2"] };
    const r = resolveEffectiveScope(tenant, undefined);
    expect(r.areaIds).toEqual(["A1", "A2"]);
    expect(r.entityTypes).toBeNull();
  });

  test("override.areaIds REPLACES tenant areaIds (does not union)", () => {
    const tenant: SyncScopePolicy = { areaIds: ["A1", "A2", "A3"] };
    const override: SyncScopeOverride = { areaIds: ["A2"] };
    const r = resolveEffectiveScope(tenant, override);
    expect(r.areaIds).toEqual(["A2"]);
  });

  test("override.areaIds intersected with tenant set drops out-of-tenant areas (cannot widen)", () => {
    const tenant: SyncScopePolicy = { areaIds: ["A1", "A2"] };
    const override: SyncScopeOverride = { areaIds: ["A2", "B1"] };
    const r = resolveEffectiveScope(tenant, override);
    expect(r.areaIds).toEqual(["A2"]);
  });

  test("entityTypes intersect: override narrows tenant default", () => {
    const tenant: SyncScopePolicy = { entityTypes: ["individual", "group"] };
    const override: SyncScopeOverride = { entityTypes: ["individual"] };
    const r = resolveEffectiveScope(tenant, override);
    expect(r.entityTypes).toEqual(["individual"]);
  });

  test("timeWindow rolling+rolling narrows to Math.min and never widens", () => {
    const tenant: SyncScopePolicy = { timeWindow: { type: "rolling", days: 30 } };
    const widerOverride: SyncScopeOverride = { timeWindow: { type: "rolling", days: 90 } };
    expect(resolveEffectiveScope(tenant, widerOverride).timeWindow).toEqual({
      type: "rolling",
      days: 30,
    });

    const narrowerOverride: SyncScopeOverride = { timeWindow: { type: "rolling", days: 14 } };
    expect(resolveEffectiveScope(tenant, narrowerOverride).timeWindow).toEqual({
      type: "rolling",
      days: 14,
    });
  });

  test("timeWindow fixed+fixed keeps the later (narrower) floor", () => {
    const tenant: SyncScopePolicy = {
      timeWindow: { type: "fixed", floor: "2026-03-01T00:00:00.000Z" },
    };
    const widerOverride: SyncScopeOverride = {
      timeWindow: { type: "fixed", floor: "2026-01-01T00:00:00.000Z" },
    };
    expect(resolveEffectiveScope(tenant, widerOverride).timeWindow).toEqual({
      type: "fixed",
      floor: "2026-03-01T00:00:00.000Z",
    });

    const narrowerOverride: SyncScopeOverride = {
      timeWindow: { type: "fixed", floor: "2026-04-15T00:00:00.000Z" },
    };
    expect(resolveEffectiveScope(tenant, narrowerOverride).timeWindow).toEqual({
      type: "fixed",
      floor: "2026-04-15T00:00:00.000Z",
    });
  });

  test("timeWindow mixed rolling+fixed produces deterministic compound window", () => {
    const a = resolveEffectiveScope(
      { timeWindow: { type: "rolling", days: 30 } },
      { timeWindow: { type: "fixed", floor: "2026-03-01T00:00:00.000Z" } },
    );
    const b = resolveEffectiveScope(
      { timeWindow: { type: "fixed", floor: "2026-03-01T00:00:00.000Z" } },
      { timeWindow: { type: "rolling", days: 30 } },
    );
    expect(a.timeWindow).toEqual({
      type: "compound",
      rollingDays: 30,
      fixedFloor: "2026-03-01T00:00:00.000Z",
    });
    expect(b.timeWindow).toEqual(a.timeWindow);
    expect(computeScopeHash(a)).toBe(computeScopeHash(b));
  });

  test("resolveTimeWindowFloor evaluates max(rollingFloor, fixedFloor) for compound", () => {
    const compound = intersectTimeWindow(
      { type: "rolling", days: 30 },
      { type: "fixed", floor: "2026-03-01T00:00:00.000Z" },
    );
    // When now = 2026-03-15, rollingFloor = 2026-02-13 < fixedFloor 2026-03-01 -> fixed wins
    const earlierNow = new Date("2026-03-15T00:00:00.000Z");
    expect(resolveTimeWindowFloor(compound, earlierNow)?.toISOString()).toBe(
      "2026-03-01T00:00:00.000Z",
    );
    // When now = 2026-05-01, rollingFloor = 2026-04-01 > fixedFloor 2026-03-01 -> rolling wins
    const laterNow = new Date("2026-05-01T00:00:00.000Z");
    expect(resolveTimeWindowFloor(compound, laterNow)?.toISOString()).toBe(
      "2026-04-01T00:00:00.000Z",
    );
  });

  test("areaIds order is normalized for hashing stability", () => {
    const r1 = resolveEffectiveScope({ areaIds: ["A2", "A1"] }, undefined);
    const r2 = resolveEffectiveScope({ areaIds: ["A1", "A2"] }, undefined);
    expect(r1.areaIds).toEqual(r2.areaIds);
  });

  test("entityTypes order is normalized for hashing stability", () => {
    const r1 = resolveEffectiveScope({ entityTypes: ["group", "individual"] }, undefined);
    const r2 = resolveEffectiveScope({ entityTypes: ["individual", "group"] }, undefined);
    expect(r1.entityTypes).toEqual(r2.entityTypes);
  });
});

describe("computeScopeHash", () => {
  test("identical scopes produce identical hashes", () => {
    const a = resolveEffectiveScope({ areaIds: ["A1"] }, undefined);
    const b = resolveEffectiveScope({ areaIds: ["A1"] }, undefined);
    expect(computeScopeHash(a)).toBe(computeScopeHash(b));
  });

  test("hash is stable across key insertion order", () => {
    const a = { areaIds: ["A1"], entityTypes: null, timeWindow: null, schemaVersion: 1 } as const;
    const b = { schemaVersion: 1 as const, timeWindow: null, entityTypes: null, areaIds: ["A1"] };
    expect(computeScopeHash(a)).toBe(computeScopeHash(b));
  });

  test("hash differs across different scopes", () => {
    const a = resolveEffectiveScope({ areaIds: ["A1"] }, undefined);
    const b = resolveEffectiveScope({ areaIds: ["A2"] }, undefined);
    expect(computeScopeHash(a)).not.toBe(computeScopeHash(b));
  });

  test("hash format is sha256:<64 hex>", () => {
    const a = resolveEffectiveScope({ areaIds: ["A1"] }, undefined);
    expect(computeScopeHash(a)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("validateEventScope — timeWindow enforcement", () => {
  const now = new Date("2026-05-01T00:00:00.000Z");

  test("rejects create event with timestamp before fixed floor", () => {
    const scope = resolveEffectiveScope(
      { timeWindow: { type: "fixed", floor: "2026-04-01T00:00:00.000Z" } },
      undefined,
    );
    expect(
      validateEventScope(
        {
          type: "create-individual",
          entityGuid: "e1",
          data: {},
          timestamp: "2026-03-15T00:00:00.000Z",
        },
        scope,
        () => undefined,
        now,
      ),
    ).toEqual({ ok: false, reason: "out_of_scope" });
  });

  test("accepts create event at or after rolling floor", () => {
    const scope = resolveEffectiveScope(
      { timeWindow: { type: "rolling", days: 30 } },
      undefined,
    );
    expect(
      validateEventScope(
        {
          type: "create-individual",
          entityGuid: "e1",
          data: {},
          timestamp: "2026-04-20T00:00:00.000Z",
        },
        scope,
        () => undefined,
        now,
      ),
    ).toEqual({ ok: true });
  });

  test("rejects update event on entity whose createdAt is before timeWindow floor", () => {
    const scope = resolveEffectiveScope(
      { timeWindow: { type: "fixed", floor: "2026-04-01T00:00:00.000Z" } },
      undefined,
    );
    expect(
      validateEventScope(
        {
          type: "update-individual",
          entityGuid: "e-old",
          data: { name: "Updated" },
          timestamp: "2026-04-25T00:00:00.000Z",
        },
        scope,
        () => ({ type: "individual", areaId: null, createdAt: "2026-01-10T00:00:00.000Z" }),
        now,
      ),
    ).toEqual({ ok: false, reason: "out_of_scope" });
  });

  test("fails closed on malformed timeWindow floor or malformed event/entity timestamps", () => {
    expect(resolveTimeWindowFloor({ type: "fixed", floor: "not-a-date" }, now)).toBeNull();
    expect(
      resolveTimeWindowFloor(
        { type: "compound", rollingDays: 30, fixedFloor: "not-a-date" },
        now,
      ),
    ).toBeNull();

    const malformedScope = resolveEffectiveScope(
      { timeWindow: { type: "fixed", floor: "not-a-date" } },
      undefined,
    );
    expect(
      validateEventScope(
        {
          type: "create-individual",
          entityGuid: "e1",
          data: {},
          timestamp: "2026-04-20T00:00:00.000Z",
        },
        malformedScope,
        () => undefined,
        now,
      ),
    ).toEqual({ ok: false, reason: "out_of_scope" });

    const validScope = resolveEffectiveScope(
      { timeWindow: { type: "fixed", floor: "2026-04-01T00:00:00.000Z" } },
      undefined,
    );
    expect(
      validateEventScope(
        {
          type: "create-individual",
          entityGuid: "e2",
          data: {},
          timestamp: "not-a-date",
        },
        validScope,
        () => undefined,
        now,
      ),
    ).toEqual({ ok: false, reason: "out_of_scope" });
  });
});
