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

import "dotenv/config";

import * as fs from "fs/promises";
import * as path from "path";
import axios from "axios";
import { get } from "lodash";
import { Pool } from "pg";
import request from "supertest";
import { v4 as uuidv4 } from "uuid";
import { FormSubmission, SyncLevel } from "@idpass/data-collect-core";
import { run } from "../syncServer";
import { SyncServerInstance, AppConfig } from "../types";
import { describeIfPostgres, ensureDatabaseExists, getConnectionString } from "./helpers/testDb";

const baseConfig: AppConfig = {
  id: "mock-config",
  artifactId: "mock-config-artifact-scope",
  name: "Mock Config",
  description: "Mock Config Description",
  version: "1.0.0",
  url: "http://localhost:3000",
  entityForms: [
    {
      id: "mock-entityform",
      title: "Mock Entityform",
      formio: { components: [] },
      name: "Mock Entityform",
      dependsOn: "",
    },
  ],
};

const postgresUrl = getConnectionString("sync_route_scope");

describeIfPostgres("Sync route — scope advertisement & enforcement", () => {
  let app: SyncServerInstance | null = null;
  let baseUrl = "";
  let adminToken = "";

  const requireApp = (): SyncServerInstance => {
    if (!app) {
      throw new Error("Sync server instance is not initialized");
    }
    return app;
  };

  const resolveBaseUrl = (instance: SyncServerInstance): string => {
    const address = instance.httpServer.address();
    if (typeof address === "object" && address && address.port) {
      return `http://127.0.0.1:${address.port}`;
    }
    return "http://127.0.0.1";
  };

  beforeAll(async () => {
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = "test-secret";
    }
    await ensureDatabaseExists(postgresUrl);
    // Apply telemetry migration so the fire-and-forget recordPull/recordPush
    // writes from /pull and /push (T4 requires X-Device-Id on scoped tenants
    // and that triggers telemetry inserts) don't surface as unhandled
    // promise rejections in the test runner.
    const telemetryPool = new Pool({ connectionString: postgresUrl });
    try {
      const migrationPath = path.resolve(
        __dirname,
        "../../../datacollect/drizzle/0001_add_sync_telemetry.sql",
      );
      const sqlText = await fs.readFile(migrationPath, "utf8");
      await telemetryPool.query(sqlText);
    } catch (err) {
      // Idempotent: ignore if tables already exist from a prior run.
      const message = (err as Error).message || "";
      if (!/already exists/i.test(message)) {
        throw err;
      }
    } finally {
      await telemetryPool.end();
    }
  });

  beforeEach(async () => {
    if (app) {
      await requireApp().closeConnection();
    }
    app = await run({
      port: 0,
      adminPassword: "admin1@",
      adminEmail: "admin@example.com",
      postgresUrl: postgresUrl as string,
    });
    const currentApp = requireApp();
    baseUrl = resolveBaseUrl(currentApp);

    // Login once per suite — express-rate-limit on /api/users/login is a
    // module-level singleton (15 attempts / 15 min) and would 429 once the
    // suite grows past 15 tests. JWT is verified symmetrically against
    // JWT_SECRET so the token survives server restarts between tests.
    if (!adminToken) {
      const loginRes = await axios.post(baseUrl + "/api/users/login", {
        email: "admin@example.com",
        password: "admin1@",
      });
      adminToken = get(loginRes.data, "token") ?? "";
    }
  });

  afterEach(async () => {
    if (!app) {
      return;
    }
    const currentApp = requireApp();
    // Drain pending fire-and-forget telemetry writes before closing the pool
    // so they don't surface as "Cannot use a pool after calling end" errors
    // in Jest's unhandled-rejection tracking.
    await currentApp.telemetryStore?.whenIdle();
    await currentApp.clearStore();
    await currentApp.closeConnection();
    app = null;
  });

  test("unscoped tenant: scope.hash is deterministic and points to unbounded", async () => {
    const currentApp = requireApp();
    await currentApp.appConfigStore.saveConfig(baseConfig);
    await currentApp.appInstanceStore.createAppInstance(baseConfig.id);

    const manager = (await currentApp.appInstanceStore.getAppInstance(baseConfig.id))?.edm;

    const formData1: FormSubmission = {
      guid: uuidv4(),
      entityGuid: uuidv4(),
      type: "create-individual",
      data: { name: "Alice", age: 30, email: "alice@example.com" },
      timestamp: "2023-01-01T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    };
    const formData2: FormSubmission = {
      guid: uuidv4(),
      entityGuid: uuidv4(),
      type: "create-individual",
      data: { name: "Bob", age: 31, email: "bob@example.com" },
      timestamp: "2023-01-02T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    };
    await manager?.submitForm(formData1);
    await manager?.submitForm(formData2);

    const response = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${baseConfig.id}`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    expect(response.body.scope).toBeDefined();
    expect(response.body.scope.areaIds).toBeNull();
    expect(response.body.scope.entityTypes).toBeNull();
    expect(response.body.scope.timeWindow).toBeNull();
    expect(response.body.scope.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(response.headers["x-sync-scope-hash"]).toBe(response.body.scope.hash);
    expect(response.body.events).toHaveLength(2);
  });

  test("scoped tenant: only events for in-scope entities are delivered", async () => {
    const currentApp = requireApp();
    const scopedConfig: AppConfig = {
      ...baseConfig,
      syncScope: { areaIds: ["A1"] },
    };
    await currentApp.appConfigStore.saveConfig(scopedConfig);
    await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

    const manager = (await currentApp.appInstanceStore.getAppInstance(scopedConfig.id))?.edm;

    const formA1: FormSubmission = {
      guid: uuidv4(),
      entityGuid: uuidv4(),
      type: "create-individual",
      data: { name: "Carol", age: 22, email: "carol@example.com", area_id: "A1" },
      timestamp: "2023-01-01T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    };
    const formA2: FormSubmission = {
      guid: uuidv4(),
      entityGuid: uuidv4(),
      type: "create-individual",
      data: { name: "Dave", age: 23, email: "dave@example.com", area_id: "A2" },
      timestamp: "2023-01-02T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    };
    await manager?.submitForm(formA1);
    await manager?.submitForm(formA2);

    const response = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${scopedConfig.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Device-Id", "device-test-1");

    expect(response.status).toBe(200);
    expect(response.body.scope.areaIds).toEqual(["A1"]);
    expect(response.body.events).toHaveLength(1);
    expect(response.body.events[0].entityGuid).toBe(formA1.entityGuid);
  });

  test("areaIds query param narrows the effective scope but cannot widen", async () => {
    const currentApp = requireApp();
    const scopedConfig: AppConfig = {
      ...baseConfig,
      syncScope: { areaIds: ["A1", "A2"] },
    };
    await currentApp.appConfigStore.saveConfig(scopedConfig);
    await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

    const manager = (await currentApp.appInstanceStore.getAppInstance(scopedConfig.id))?.edm;

    const formA1: FormSubmission = {
      guid: uuidv4(),
      entityGuid: uuidv4(),
      type: "create-individual",
      data: { name: "Eve", age: 24, email: "eve@example.com", area_id: "A1" },
      timestamp: "2023-01-01T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    };
    const formA2: FormSubmission = {
      guid: uuidv4(),
      entityGuid: uuidv4(),
      type: "create-individual",
      data: { name: "Frank", age: 25, email: "frank@example.com", area_id: "A2" },
      timestamp: "2023-01-02T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    };
    const formA3: FormSubmission = {
      guid: uuidv4(),
      entityGuid: uuidv4(),
      type: "create-individual",
      data: { name: "Grace", age: 26, email: "grace@example.com", area_id: "A3" },
      timestamp: "2023-01-03T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    };
    await manager?.submitForm(formA1);
    await manager?.submitForm(formA2);
    await manager?.submitForm(formA3);

    const response = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${scopedConfig.id}&areaIds=A2,A3`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Device-Id", "device-test-1");

    expect(response.status).toBe(200);
    // Tenant scope is ["A1","A2"]; query hint is ["A2","A3"]; intersection is ["A2"].
    expect(response.body.events).toHaveLength(1);
    expect(response.body.events[0].entityGuid).toBe(formA2.entityGuid);
  });

  test("two pulls with the same scope yield identical scope.hash", async () => {
    const currentApp = requireApp();
    const scopedConfig: AppConfig = {
      ...baseConfig,
      syncScope: { areaIds: ["A1"] },
    };
    await currentApp.appConfigStore.saveConfig(scopedConfig);
    await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

    const r1 = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${scopedConfig.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Device-Id", "device-test-1");
    const r2 = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${scopedConfig.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Device-Id", "device-test-1");

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body.scope.hash).toBe(r2.body.scope.hash);
  });

  test("disjoint query areaIds and tenant scope returns empty events (cannot widen)", async () => {
    const currentApp = requireApp();
    const scopedConfig: AppConfig = {
      ...baseConfig,
      syncScope: { areaIds: ["A1"] },
    };
    await currentApp.appConfigStore.saveConfig(scopedConfig);
    await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

    const manager = (await currentApp.appInstanceStore.getAppInstance(scopedConfig.id))?.edm;

    const formA1: FormSubmission = {
      guid: uuidv4(),
      entityGuid: uuidv4(),
      type: "create-individual",
      data: { name: "Heidi", age: 27, email: "heidi@example.com", area_id: "A1" },
      timestamp: "2023-01-01T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    };
    await manager?.submitForm(formA1);

    const response = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${scopedConfig.id}&areaIds=A99`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Device-Id", "device-test-1");

    expect(response.status).toBe(200);
    // Tenant scope is ["A1"]; query hint is ["A99"]; intersection is [] →
    // deliver nothing, never widen. The full unfiltered tenant stream must
    // not leak.
    expect(response.body.events).toHaveLength(0);
    expect(response.body.nextCursor).toBeNull();
    // scope.areaIds advertises the server-side resolved scope (tenant policy
    // + assignment override), NOT the post-query-intersection result. The
    // query hint is request-scoped narrowing, not part of persistent scope.
    expect(response.body.scope.areaIds).toEqual(["A1"]);
  });

  test("areaIds query param is capped + deduped to prevent DoS", async () => {
    const currentApp = requireApp();
    await currentApp.appConfigStore.saveConfig(baseConfig);
    await currentApp.appInstanceStore.createAppInstance(baseConfig.id);

    // 200 ids, mostly dups (only 10 distinct). Without dedup+cap this would
    // fan out to 200 parallel searchEntities calls.
    const ids = Array.from({ length: 200 }, (_, i) => `AREA-${i % 10}`).join(",");

    const res = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${baseConfig.id}&areaIds=${encodeURIComponent(ids)}`)
      .set("Authorization", `Bearer ${adminToken}`);

    // No assertion on event count — just that the route returns 200 quickly
    // without exhausting the Postgres connection pool. Existence of the cap
    // is verified by the fact this completes within Jest's default timeout.
    expect(res.status).toBe(200);
  });

  test("scope-policy edit between pulls yields different hashes", async () => {
    const currentApp = requireApp();
    await currentApp.appConfigStore.saveConfig(baseConfig);
    await currentApp.appInstanceStore.createAppInstance(baseConfig.id);

    const r1 = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${baseConfig.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(r1.status).toBe(200);
    const h1 = r1.body.scope.hash;

    const updated: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
    await currentApp.appConfigStore.saveConfig(updated);
    await currentApp.appInstanceStore.updateAppInstance(updated.id);

    const r2 = await request(currentApp.httpServer)
      .get(`/api/sync/pull?configId=${baseConfig.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Device-Id", "device-test-1");
    expect(r2.status).toBe(200);
    const h2 = r2.body.scope.hash;

    expect(h1).not.toBe(h2);
  });

  // ---------------------------------------------------------------------------
  // /push scope enforcement (Phase 3, T5)
  // ---------------------------------------------------------------------------

  describe("Sync route — /push scope enforcement", () => {
    const DEVICE_ID = "device-test-1";

    const buildCreateIndividual = (overrides: Partial<FormSubmission> & {
      data?: Record<string, unknown>;
    }): FormSubmission => {
      const { data: dataOverride, ...rest } = overrides;
      return {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-individual",
        timestamp: "2023-01-01T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
        ...rest,
        data: { name: "Sample", age: 21, ...(dataOverride ?? {}) },
      };
    };

    test("unscoped tenant: /push enforces nothing (X-Device-Id optional)", async () => {
      const currentApp = requireApp();
      await currentApp.appConfigStore.saveConfig(baseConfig);
      await currentApp.appInstanceStore.createAppInstance(baseConfig.id);

      const events: FormSubmission[] = [
        buildCreateIndividual({
          data: { name: "Alice", age: 30, email: "alice@example.com", area_id: "X1" },
          timestamp: "2023-01-01T00:00:00.000Z",
        }),
        buildCreateIndividual({
          data: { name: "Bob", age: 31, email: "bob@example.com" },
          timestamp: "2023-01-02T00:00:00.000Z",
        }),
      ];

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events, configId: baseConfig.id })
        .set("Authorization", `Bearer ${adminToken}`);

      expect(response.status).toBe(200);
      expect(response.body.status).toBe("success");
      expect(response.body.applied).toBe(2);
      expect(response.body.failed).toEqual([]);
    });

    test("scoped {areaIds:['A1']}: mixed batch returns 207 with one accepted, one rejected", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const eventA1 = buildCreateIndividual({
        data: { name: "Carol", age: 22, email: "carol@example.com", area_id: "A1" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });
      const eventA2 = buildCreateIndividual({
        data: { name: "Dave", age: 23, email: "dave@example.com", area_id: "A2" },
        timestamp: "2023-01-02T00:00:00.000Z",
      });

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [eventA1, eventA2], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(response.status).toBe(207);
      expect(response.body.status).toBe("partial");
      expect(response.body.applied).toBe(1);
      expect(response.body.failed).toHaveLength(1);
      expect(response.body.failed[0]).toMatchObject({
        guid: eventA2.guid,
        entityGuid: eventA2.entityGuid,
        type: "create-individual",
        reason: "out_of_scope",
      });

      // Verify A1 was actually applied — read directly via the manager so we
      // bypass /pull's scope-aware filtering (which would also exclude A2 for
      // unrelated reasons).
      const manager = (await currentApp.appInstanceStore.getAppInstance(scopedConfig.id))?.edm;
      const stored = await manager?.getEntity(eventA1.entityGuid);
      expect(stored?.modified.data.name).toBe("Carol");
      // And the rejected one was NOT persisted.
      await expect(manager?.getEntity(eventA2.entityGuid)).rejects.toThrow();
    });

    test("scoped {areaIds:['A1']}: create with no area_id is all-rejected (422)", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const event = buildCreateIndividual({
        data: { name: "Eve", age: 24, email: "eve@example.com" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [event], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(response.status).toBe(422);
      expect(response.body.status).toBe("error");
      expect(response.body.applied).toBe(0);
      expect(response.body.failed).toHaveLength(1);
      expect(response.body.failed[0]).toMatchObject({
        guid: event.guid,
        entityGuid: event.entityGuid,
        type: "create-individual",
        reason: "out_of_scope",
      });
    });

    test("scoped {entityTypes:['individual']}: create-individual passes, create-group rejected", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = {
        ...baseConfig,
        syncScope: { entityTypes: ["individual"] },
      };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      // create-individual without area_id should be accepted (no areaIds dim).
      const indivEvent = buildCreateIndividual({
        data: { name: "Frank", age: 25, email: "frank@example.com" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });

      const indivResponse = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [indivEvent], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(indivResponse.status).toBe(200);
      expect(indivResponse.body.status).toBe("success");
      expect(indivResponse.body.applied).toBe(1);
      expect(indivResponse.body.failed).toEqual([]);

      // create-group (entityType "group") must be rejected.
      const groupEvent: FormSubmission = {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-group",
        data: { name: "Some Household", members: [] },
        timestamp: "2023-01-02T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };

      const groupResponse = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [groupEvent], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(groupResponse.status).toBe(422);
      expect(groupResponse.body.status).toBe("error");
      expect(groupResponse.body.applied).toBe(0);
      expect(groupResponse.body.failed).toHaveLength(1);
      expect(groupResponse.body.failed[0]).toMatchObject({
        guid: groupEvent.guid,
        entityGuid: groupEvent.entityGuid,
        type: "create-group",
        reason: "out_of_scope",
      });
    });

    test("scoped {areaIds:['A1']}: update on out-of-scope entity (A2) is rejected (out_of_scope)", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const manager = (await currentApp.appInstanceStore.getAppInstance(scopedConfig.id))?.edm;
      // Pre-seed an A2 entity directly via submitForm — admin/in-process path
      // bypasses scope (it does not go through HTTP).
      const seed: FormSubmission = {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-individual",
        data: { name: "Grace", age: 26, email: "grace@example.com", area_id: "A2" },
        timestamp: "2023-01-01T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      await manager?.submitForm(seed);

      // Push an update-individual for the seeded entity. No area_id in payload
      // — rejection must come from the looked-up entity's stored area.
      const updateEvent: FormSubmission = {
        guid: uuidv4(),
        entityGuid: seed.entityGuid,
        type: "update-individual",
        data: { name: "Grace Updated" },
        timestamp: "2023-02-01T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [updateEvent], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(response.status).toBe(422);
      expect(response.body.applied).toBe(0);
      expect(response.body.failed).toHaveLength(1);
      expect(response.body.failed[0]).toMatchObject({
        guid: updateEvent.guid,
        entityGuid: seed.entityGuid,
        type: "update-individual",
        reason: "out_of_scope",
      });

      // Sanity: the entity still has its original name.
      const stored = await manager?.getEntity(seed.entityGuid);
      expect(stored?.modified.data.name).toBe("Grace");
    });

    test("scoped: update on unknown entity is rejected (unknown_entity)", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const updateEvent: FormSubmission = {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "update-individual",
        data: { name: "Phantom" },
        timestamp: "2023-01-01T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [updateEvent], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(response.status).toBe(422);
      expect(response.body.applied).toBe(0);
      expect(response.body.failed).toHaveLength(1);
      expect(response.body.failed[0]).toMatchObject({
        guid: updateEvent.guid,
        entityGuid: updateEvent.entityGuid,
        type: "update-individual",
        reason: "unknown_entity",
      });
    });

    test("scoped /push without X-Device-Id returns 400 DEVICE_ID_REQUIRED", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const event = buildCreateIndividual({
        data: { name: "Heidi", age: 27, email: "heidi@example.com", area_id: "A1" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [event], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`);

      expect(response.status).toBe(400);
      expect(response.body.status).toBe("error");
      expect(response.body.code).toBe("DEVICE_ID_REQUIRED");
      expect(response.body.message).toMatch(/X-Device-Id/);
    });

    test("unscoped /push without X-Device-Id returns 200 (header optional)", async () => {
      const currentApp = requireApp();
      await currentApp.appConfigStore.saveConfig(baseConfig);
      await currentApp.appInstanceStore.createAppInstance(baseConfig.id);

      const event = buildCreateIndividual({
        data: { name: "Ivan", age: 28, email: "ivan@example.com" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [event], configId: baseConfig.id })
        .set("Authorization", `Bearer ${adminToken}`);

      expect(response.status).toBe(200);
      expect(response.body.status).toBe("success");
      expect(response.body.applied).toBe(1);
      expect(response.body.failed).toEqual([]);
    });

    test("scoped {areaIds:['A1']}: all-out-of-scope mixed batch returns 422 with two rejections", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const indivA2 = buildCreateIndividual({
        data: { name: "Judy", age: 29, email: "judy@example.com", area_id: "A2" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });
      const groupA2: FormSubmission = {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-group",
        data: { name: "A2 Household", area_id: "A2", members: [] },
        timestamp: "2023-01-02T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [indivA2, groupA2], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(response.status).toBe(422);
      expect(response.body.status).toBe("error");
      expect(response.body.applied).toBe(0);
      expect(response.body.failed).toHaveLength(2);
      expect(response.body.failed.every((f: { reason: string }) => f.reason === "out_of_scope")).toBe(true);
      const rejectedGuids = new Set(response.body.failed.map((f: { guid: string }) => f.guid));
      expect(rejectedGuids.has(indivA2.guid)).toBe(true);
      expect(rejectedGuids.has(groupA2.guid)).toBe(true);
    });

    test("scoped {areaIds:['A1']}: applied events preserve submission/timestamp order on /pull (with in-batch create→update of same entity)", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      // Original plan T5 case 10 batch: create-A1, create-A2 (rejected),
      // create-A1, update of the FIRST in-batch entity. Validation seeds
      // synthetic refs for in-batch creates BEFORE the per-event scope check
      // so the update resolves cleanly via lookup.
      const createA1First = buildCreateIndividual({
        data: { name: "Karl", age: 30, email: "karl@example.com", area_id: "A1" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });
      const createA2Rejected = buildCreateIndividual({
        data: { name: "Liam", age: 31, email: "liam@example.com", area_id: "A2" },
        timestamp: "2023-01-02T00:00:00.000Z",
      });
      const createA1Second = buildCreateIndividual({
        data: { name: "Mona", age: 32, email: "mona@example.com", area_id: "A1" },
        timestamp: "2023-01-03T00:00:00.000Z",
      });
      const updateA1First: FormSubmission = {
        guid: uuidv4(),
        entityGuid: createA1First.entityGuid,
        type: "update-individual",
        data: { name: "Karl Updated" },
        timestamp: "2023-01-04T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };

      const events = [createA1First, createA2Rejected, createA1Second, updateA1First];

      const pushRes = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events, configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(pushRes.status).toBe(207);
      expect(pushRes.body.status).toBe("partial");
      expect(pushRes.body.applied).toBe(3);
      expect(pushRes.body.failed).toHaveLength(1);
      expect(pushRes.body.failed[0]).toMatchObject({
        guid: createA2Rejected.guid,
        reason: "out_of_scope",
      });

      // /pull and assert delivered events are sorted ASC by timestamp and
      // contain the three accepted batch events in submission order.
      const pullRes = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${scopedConfig.id}&areaIds=A1`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(pullRes.status).toBe(200);
      const acceptedGuids = new Set([
        createA1First.guid,
        createA1Second.guid,
        updateA1First.guid,
      ]);
      const deliveredAccepted = pullRes.body.events
        .map((e: { guid: string; timestamp: string }) => e)
        .filter((e: { guid: string }) => acceptedGuids.has(e.guid));
      expect(deliveredAccepted.map((e: { guid: string }) => e.guid)).toEqual([
        createA1First.guid,
        createA1Second.guid,
        updateA1First.guid,
      ]);

      // Timestamps of the full delivered stream must be non-decreasing.
      const timestamps = pullRes.body.events.map((e: { timestamp: string }) => e.timestamp);
      const sorted = [...timestamps].sort();
      expect(timestamps).toEqual(sorted);

      // The update must have applied, not just been delivered: Karl's name
      // was changed in storage.
      const manager = (await currentApp.appInstanceStore.getAppInstance(scopedConfig.id))?.edm;
      const stored = await manager?.getEntity(createA1First.entityGuid);
      expect(stored?.modified.data.name).toBe("Karl Updated");
    });

    test("scoped /push: in-batch create then update of same entity is applied", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const create = buildCreateIndividual({
        data: { name: "Nora", age: 33, email: "nora@example.com", area_id: "A1" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });
      // update without area_id — must resolve through the in-batch create's
      // synthetic ref and pass the area scope check.
      const update: FormSubmission = {
        guid: uuidv4(),
        entityGuid: create.entityGuid,
        type: "update-individual",
        data: { name: "Nora Updated" },
        timestamp: "2023-01-02T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [create, update], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(response.status).toBe(200);
      expect(response.body.status).toBe("success");
      expect(response.body.applied).toBe(2);
      expect(response.body.failed).toEqual([]);

      const manager = (await currentApp.appInstanceStore.getAppInstance(scopedConfig.id))?.edm;
      const stored = await manager?.getEntity(create.entityGuid);
      expect(stored?.modified.data.name).toBe("Nora Updated");
    });

    test("scoped /push: in-batch rejected create followed by update of same entity → both rejected for same reason (out_of_scope)", async () => {
      // Decision rule: when an in-batch create is rejected by
      // scope, we still seed its synthetic ref into the lookup map so a
      // following update gets the SAME reason (out_of_scope) instead of the
      // confusing "unknown_entity". This gives clients a consistent error
      // surface for the whole entity lifecycle in the batch.
      const currentApp = requireApp();
      const scopedConfig: AppConfig = { ...baseConfig, syncScope: { areaIds: ["A1"] } };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const createA2 = buildCreateIndividual({
        data: { name: "Oscar", age: 34, email: "oscar@example.com", area_id: "A2" },
        timestamp: "2023-01-01T00:00:00.000Z",
      });
      const updateSame: FormSubmission = {
        guid: uuidv4(),
        entityGuid: createA2.entityGuid,
        type: "update-individual",
        data: { name: "Oscar Updated" },
        timestamp: "2023-01-02T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };

      const response = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [createA2, updateSame], configId: scopedConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(response.status).toBe(422);
      expect(response.body.status).toBe("error");
      expect(response.body.applied).toBe(0);
      expect(response.body.failed).toHaveLength(2);
      expect(response.body.failed.every((f: { reason: string }) => f.reason === "out_of_scope")).toBe(true);
      const rejectedGuids = new Set(response.body.failed.map((f: { guid: string }) => f.guid));
      expect(rejectedGuids.has(createA2.guid)).toBe(true);
      expect(rejectedGuids.has(updateSame.guid)).toBe(true);
    });

    test("GET /pull with entityTypes:['individual'] excludes group events (and vice versa)", async () => {
      const currentApp = requireApp();
      const indivOnlyConfig: AppConfig = {
        ...baseConfig,
        syncScope: { entityTypes: ["individual"] },
      };
      await currentApp.appConfigStore.saveConfig(indivOnlyConfig);
      await currentApp.appInstanceStore.createAppInstance(indivOnlyConfig.id);

      const manager = (await currentApp.appInstanceStore.getAppInstance(indivOnlyConfig.id))?.edm;
      const indivEvent = buildCreateIndividual({
        data: { name: "Individual A", age: 30, area_id: "A1" },
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      const groupEvent: FormSubmission = {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-group",
        data: { name: "Household A", area_id: "A1", members: [] },
        timestamp: "2026-01-02T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      await manager?.submitForm(indivEvent);
      await manager?.submitForm(groupEvent);

      const pullIndiv = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${indivOnlyConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(pullIndiv.status).toBe(200);
      expect(pullIndiv.body.events).toHaveLength(1);
      expect(pullIndiv.body.events[0].entityGuid).toBe(indivEvent.entityGuid);
      expect(pullIndiv.body.nextCursor).toBeNull();

      // Switch policy to group-only and verify only group events are delivered.
      const groupOnlyConfig: AppConfig = {
        ...baseConfig,
        syncScope: { entityTypes: ["group"] },
      };
      await currentApp.appConfigStore.saveConfig(groupOnlyConfig);
      await currentApp.appInstanceStore.updateAppInstance(groupOnlyConfig.id);

      const pullGroup = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${groupOnlyConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(pullGroup.status).toBe(200);
      expect(pullGroup.body.events).toHaveLength(1);
      expect(pullGroup.body.events[0].entityGuid).toBe(groupEvent.entityGuid);
      expect(pullGroup.body.nextCursor).toBeNull();
    });

    test("GET /pull with combined { areaIds, entityTypes, timeWindow } intersects all active dimensions", async () => {
      const currentApp = requireApp();
      const combinedConfig: AppConfig = {
        ...baseConfig,
        syncScope: {
          areaIds: ["A1"],
          entityTypes: ["individual"],
          timeWindow: { type: "fixed", floor: "2026-03-01T00:00:00.000Z" },
        },
      };
      await currentApp.appConfigStore.saveConfig(combinedConfig);
      await currentApp.appInstanceStore.createAppInstance(combinedConfig.id);

      const manager = (await currentApp.appInstanceStore.getAppInstance(combinedConfig.id))?.edm;

      // Matches all 3 dimensions
      const match = buildCreateIndividual({
        data: { name: "Match", age: 25, area_id: "A1" },
        timestamp: "2026-04-01T00:00:00.000Z",
      });
      // Wrong area
      const wrongArea = buildCreateIndividual({
        data: { name: "WrongArea", age: 25, area_id: "A2" },
        timestamp: "2026-04-02T00:00:00.000Z",
      });
      // Wrong type
      const wrongType: FormSubmission = {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-group",
        data: { name: "WrongType", area_id: "A1", members: [] },
        timestamp: "2026-04-03T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      // Before timeWindow floor
      const tooOld = buildCreateIndividual({
        data: { name: "TooOld", age: 25, area_id: "A1" },
        timestamp: "2026-01-15T00:00:00.000Z",
      });

      await manager?.submitForm(tooOld);
      await manager?.submitForm(match);
      await manager?.submitForm(wrongArea);
      await manager?.submitForm(wrongType);

      const pullRes = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${combinedConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(pullRes.status).toBe(200);
      expect(pullRes.body.events).toHaveLength(1);
      expect(pullRes.body.events[0].entityGuid).toBe(match.entityGuid);
      expect(pullRes.body.nextCursor).toBeNull();
    });

    test("timeWindow-only scope requires X-Device-Id and rejects out-of-window /push events", async () => {
      const currentApp = requireApp();
      const twConfig: AppConfig = {
        ...baseConfig,
        syncScope: {
          timeWindow: { type: "fixed", floor: "2026-04-01T00:00:00.000Z" },
        },
      };
      await currentApp.appConfigStore.saveConfig(twConfig);
      await currentApp.appInstanceStore.createAppInstance(twConfig.id);

      const noDeviceRes = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${twConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(noDeviceRes.status).toBe(400);
      expect(noDeviceRes.body.code).toBe("DEVICE_ID_REQUIRED");

      const oldEvent = buildCreateIndividual({
        data: { name: "BeforeFloor", age: 20 },
        timestamp: "2026-02-01T00:00:00.000Z",
      });
      const newEvent = buildCreateIndividual({
        data: { name: "AfterFloor", age: 21 },
        timestamp: "2026-04-10T00:00:00.000Z",
      });

      const pushRes = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [oldEvent, newEvent], configId: twConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(pushRes.status).toBe(207);
      expect(pushRes.body.applied).toBe(1);
      expect(pushRes.body.failed).toHaveLength(1);
      expect(pushRes.body.failed[0]).toMatchObject({
        guid: oldEvent.guid,
        reason: "out_of_scope",
      });
    });

    test("2nd-cycle scoped pull: advances watermark past trailing out-of-scope events with zero duplicates", async () => {
      const currentApp = requireApp();
      const scopedConfig: AppConfig = {
        ...baseConfig,
        syncScope: { areaIds: ["A1"], entityTypes: ["individual"] },
      };
      await currentApp.appConfigStore.saveConfig(scopedConfig);
      await currentApp.appInstanceStore.createAppInstance(scopedConfig.id);

      const manager = (await currentApp.appInstanceStore.getAppInstance(scopedConfig.id))?.edm;

      // Cycle 1 seed: 1 in-scope event followed by 1 trailing out-of-scope event
      const inScope1 = buildCreateIndividual({
        data: { name: "InScope1", age: 30, area_id: "A1" },
        timestamp: "2026-05-01T00:00:00.000Z",
      });
      const outOfScope1 = buildCreateIndividual({
        data: { name: "OutOfScope1", age: 31, area_id: "A2" },
        timestamp: "2026-05-01T00:01:00.000Z",
      });
      await manager?.submitForm(inScope1);
      await manager?.submitForm(outOfScope1);

      // Cycle 1 pull
      const pull1 = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${scopedConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(pull1.status).toBe(200);
      expect(pull1.body.events.map((e: { guid: string }) => e.guid)).toEqual([inScope1.guid]);
      // Final page (< pageSize) MUST return nextCursor: null (no extra empty round-trip)
      expect(pull1.body.nextCursor).toBeNull();
      // syncCursor advances past the trailing out-of-scope event
      expect(pull1.body.syncCursor).toBe(`${outOfScope1.timestamp}|${outOfScope1.guid}`);

      // Push a new in-scope edit + a new trailing out-of-scope edit
      const inScope2: FormSubmission = {
        guid: uuidv4(),
        entityGuid: inScope1.entityGuid,
        type: "update-individual",
        data: { name: "InScope1 Updated" },
        timestamp: "2026-05-01T00:02:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      const outOfScope2 = buildCreateIndividual({
        data: { name: "OutOfScope2", age: 32, area_id: "A2" },
        timestamp: "2026-05-01T00:03:00.000Z",
      });
      await manager?.submitForm(inScope2);
      await manager?.submitForm(outOfScope2);

      // Cycle 2 pull starting from Cycle 1's syncCursor
      const pull2 = await request(currentApp.httpServer)
        .get(
          `/api/sync/pull?configId=${scopedConfig.id}&since=${encodeURIComponent(pull1.body.syncCursor)}`,
        )
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);

      expect(pull2.status).toBe(200);
      expect(pull2.body.events.map((e: { guid: string }) => e.guid)).toEqual([inScope2.guid]);
      expect(pull2.body.nextCursor).toBeNull();
      expect(pull2.body.syncCursor).toBe(`${outOfScope2.timestamp}|${outOfScope2.guid}`);
    });

    test("pre-floor entity updated post-floor is excluded on /pull (no orphaned update) and rejected on /push", async () => {
      const currentApp = requireApp();
      const twConfig: AppConfig = {
        ...baseConfig,
        syncScope: {
          timeWindow: { type: "fixed", floor: "2026-04-01T00:00:00.000Z" },
        },
      };
      await currentApp.appConfigStore.saveConfig(twConfig);
      await currentApp.appInstanceStore.createAppInstance(twConfig.id);

      const manager = (await currentApp.appInstanceStore.getAppInstance(twConfig.id))?.edm;

      // Seed a pre-floor entity, then update it post-floor via admin/in-process path.
      const preFloorCreate = buildCreateIndividual({
        data: { name: "PreFloor", age: 40 },
        timestamp: "2026-01-10T00:00:00.000Z",
      });
      const postFloorUpdate: FormSubmission = {
        guid: uuidv4(),
        entityGuid: preFloorCreate.entityGuid,
        type: "update-individual",
        data: { name: "PreFloor Updated Post-Floor" },
        timestamp: "2026-04-15T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      await manager?.submitForm(preFloorCreate);
      await manager?.submitForm(postFloorUpdate);

      // /pull must NOT deliver the orphaned post-floor update for the pre-floor entity.
      const pullRes = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${twConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);
      expect(pullRes.status).toBe(200);
      expect(pullRes.body.events).toHaveLength(0);

      // /push must also reject a new post-floor update targeting that pre-floor entity.
      const clientUpdate: FormSubmission = {
        guid: uuidv4(),
        entityGuid: preFloorCreate.entityGuid,
        type: "update-individual",
        data: { name: "Client Attempt" },
        timestamp: "2026-04-20T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      const pushRes = await request(currentApp.httpServer)
        .post("/api/sync/push")
        .send({ events: [clientUpdate], configId: twConfig.id })
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);
      expect(pushRes.status).toBe(422);
      expect(pushRes.body.failed[0]).toMatchObject({
        guid: clientUpdate.guid,
        reason: "out_of_scope",
      });
    });

    test("entityTypes-only scoped pull: delete-entity survives row removal on the second cycle", async () => {
      const currentApp = requireApp();
      const typeConfig: AppConfig = {
        ...baseConfig,
        syncScope: { entityTypes: ["individual"] },
      };
      await currentApp.appConfigStore.saveConfig(typeConfig);
      await currentApp.appInstanceStore.createAppInstance(typeConfig.id);

      const manager = (await currentApp.appInstanceStore.getAppInstance(typeConfig.id))?.edm;
      const inScopeCreate = buildCreateIndividual({
        data: { name: "WillDelete", age: 30, area_id: "A1" },
        timestamp: "2026-06-01T00:00:00.000Z",
      });
      const outOfScopeCreate: FormSubmission = {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-group",
        data: { name: "Excluded Group", area_id: "A1", members: [] },
        timestamp: "2026-06-01T00:01:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      await manager?.submitForm(inScopeCreate);
      await manager?.submitForm(outOfScopeCreate);

      const pull1 = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${typeConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);
      expect(pull1.status).toBe(200);
      expect(pull1.body.events.map((e: { guid: string }) => e.guid)).toEqual([inScopeCreate.guid]);
      expect(pull1.body.syncCursor).toBe(`${outOfScopeCreate.timestamp}|${outOfScopeCreate.guid}`);

      const inScopeDelete: FormSubmission = {
        guid: uuidv4(),
        entityGuid: inScopeCreate.entityGuid,
        type: "delete-entity",
        data: { name: "WillDelete" },
        timestamp: "2026-06-01T00:02:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      const outOfScopeDelete: FormSubmission = {
        guid: uuidv4(),
        entityGuid: outOfScopeCreate.entityGuid,
        type: "delete-entity",
        data: { name: "Excluded Group" },
        timestamp: "2026-06-01T00:03:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      await manager?.submitForm(inScopeDelete);
      await manager?.submitForm(outOfScopeDelete);
      await expect(manager?.getEntity(inScopeCreate.entityGuid)).rejects.toThrow();

      const pull2 = await request(currentApp.httpServer)
        .get(
          `/api/sync/pull?configId=${typeConfig.id}&since=${encodeURIComponent(pull1.body.syncCursor)}`,
        )
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);
      expect(pull2.status).toBe(200);
      expect(pull2.body.events.map((e: { guid: string }) => e.guid)).toEqual([inScopeDelete.guid]);
      expect(pull2.body.nextCursor).toBeNull();
      expect(pull2.body.syncCursor).toBe(`${outOfScopeDelete.timestamp}|${outOfScopeDelete.guid}`);
    });

    test("timeWindow-only scoped pull: delete-entity survives row removal on the second cycle", async () => {
      const currentApp = requireApp();
      const twConfig: AppConfig = {
        ...baseConfig,
        syncScope: {
          timeWindow: { type: "fixed", floor: "2026-04-01T00:00:00.000Z" },
        },
      };
      await currentApp.appConfigStore.saveConfig(twConfig);
      await currentApp.appInstanceStore.createAppInstance(twConfig.id);

      const manager = (await currentApp.appInstanceStore.getAppInstance(twConfig.id))?.edm;
      const preFloorCreate = buildCreateIndividual({
        data: { name: "BeforeFloor", age: 20 },
        timestamp: "2026-01-10T00:00:00.000Z",
      });
      const inScopeCreate = buildCreateIndividual({
        data: { name: "AfterFloor", age: 21 },
        timestamp: "2026-04-10T00:00:00.000Z",
      });
      await manager?.submitForm(preFloorCreate);
      await manager?.submitForm(inScopeCreate);

      const pull1 = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${twConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);
      expect(pull1.status).toBe(200);
      expect(pull1.body.events.map((e: { guid: string }) => e.guid)).toEqual([inScopeCreate.guid]);
      expect(pull1.body.syncCursor).toBe(`${inScopeCreate.timestamp}|${inScopeCreate.guid}`);

      const inScopeDelete: FormSubmission = {
        guid: uuidv4(),
        entityGuid: inScopeCreate.entityGuid,
        type: "delete-entity",
        data: { name: "AfterFloor" },
        timestamp: "2026-04-20T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      const preFloorDelete: FormSubmission = {
        guid: uuidv4(),
        entityGuid: preFloorCreate.entityGuid,
        type: "delete-entity",
        data: { name: "BeforeFloor" },
        timestamp: "2026-04-21T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      await manager?.submitForm(inScopeDelete);
      await manager?.submitForm(preFloorDelete);

      const pull2 = await request(currentApp.httpServer)
        .get(
          `/api/sync/pull?configId=${twConfig.id}&since=${encodeURIComponent(pull1.body.syncCursor)}`,
        )
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);
      expect(pull2.status).toBe(200);
      expect(pull2.body.events.map((e: { guid: string }) => e.guid)).toEqual([inScopeDelete.guid]);
      expect(pull2.body.nextCursor).toBeNull();
      expect(pull2.body.syncCursor).toBe(`${preFloorDelete.timestamp}|${preFloorDelete.guid}`);
    });

    test("areaIds-only scoped pull: delete-entity delivered only for in-scope entity", async () => {
      const currentApp = requireApp();
      const areaConfig: AppConfig = {
        ...baseConfig,
        syncScope: { areaIds: ["A1"] },
      };
      await currentApp.appConfigStore.saveConfig(areaConfig);
      await currentApp.appInstanceStore.createAppInstance(areaConfig.id);

      const manager = (await currentApp.appInstanceStore.getAppInstance(areaConfig.id))?.edm;
      const inScopeCreate = buildCreateIndividual({
        data: { name: "AreaOne", age: 30, area_id: "A1" },
        timestamp: "2026-07-01T00:00:00.000Z",
      });
      const outOfScopeCreate = buildCreateIndividual({
        data: { name: "AreaTwo", age: 31, area_id: "A2" },
        timestamp: "2026-07-01T00:01:00.000Z",
      });
      await manager?.submitForm(inScopeCreate);
      await manager?.submitForm(outOfScopeCreate);

      const pull1 = await request(currentApp.httpServer)
        .get(`/api/sync/pull?configId=${areaConfig.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);
      expect(pull1.status).toBe(200);
      expect(pull1.body.events.map((e: { guid: string }) => e.guid)).toEqual([inScopeCreate.guid]);
      expect(pull1.body.syncCursor).toBe(`${outOfScopeCreate.timestamp}|${outOfScopeCreate.guid}`);

      const inScopeDelete: FormSubmission = {
        guid: uuidv4(),
        entityGuid: inScopeCreate.entityGuid,
        type: "delete-entity",
        data: { name: "AreaOne" },
        timestamp: "2026-07-01T00:02:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      const outOfScopeDelete: FormSubmission = {
        guid: uuidv4(),
        entityGuid: outOfScopeCreate.entityGuid,
        type: "delete-entity",
        data: { name: "AreaTwo" },
        timestamp: "2026-07-01T00:03:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };
      await manager?.submitForm(inScopeDelete);
      await manager?.submitForm(outOfScopeDelete);

      const pull2 = await request(currentApp.httpServer)
        .get(
          `/api/sync/pull?configId=${areaConfig.id}&since=${encodeURIComponent(pull1.body.syncCursor)}`,
        )
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Device-Id", DEVICE_ID);
      expect(pull2.status).toBe(200);
      expect(pull2.body.events.map((e: { guid: string }) => e.guid)).toEqual([inScopeDelete.guid]);
      expect(pull2.body.nextCursor).toBeNull();
      expect(pull2.body.syncCursor).toBe(`${outOfScopeDelete.timestamp}|${outOfScopeDelete.guid}`);
    });
  });
});
