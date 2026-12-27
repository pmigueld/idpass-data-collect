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
 * KIND, either express or implied. See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import "dotenv/config";

import axios from "axios";
import { Pool } from "pg";
import { v4 as uuidv4 } from "uuid";
import {
  EventStoreImpl,
  PostgresEventStorageAdapter,
  SyncLevel,
  createDrizzleFromPool,
  type FormSubmission,
} from "@idpass/data-collect-core";
import { run } from "../syncServer";
import { SyncServerInstance, AppConfig } from "../types";
import { processTransactionalBatch } from "../utils/transactionalEdm";
import { getConnectionString, ensureDatabaseExists, describeIfPostgres } from "./helpers/testDb";

const baseConfig: AppConfig = {
  id: "conn-test",
  artifactId: "conn-test-artifact",
  name: "Connection Test",
  description: "Connection handling test",
  version: "1.0.0",
  url: "http://localhost:3000",
  entityForms: [
    {
      id: "conn-entity-form",
      title: "Connection Entity Form",
      formio: { components: [] },
      name: "Connection Entity Form",
      dependsOn: "",
    },
  ],
};

function makeEvent(overrides: Partial<FormSubmission> = {}): FormSubmission {
  return {
    guid: uuidv4(),
    entityGuid: uuidv4(),
    type: "create-individual",
    data: { name: "Test Person" },
    timestamp: new Date().toISOString(),
    userId: "test-user",
    syncLevel: SyncLevel.LOCAL,
    ...overrides,
  };
}

async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function closePool(pool: Pool): Promise<void> {
  await Promise.race([
    pool.end().catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 500);
      timer.unref?.();
    }),
  ]);
}

describeIfPostgres("Sync push connection handling", () => {
  const connectionString = getConnectionString("sync_push_connections");
  const runSuffix = uuidv4().slice(0, 8);
  const smallPoolTenant = `conn-small-pool-${runSuffix}`;
  const burstConfig = {
    ...baseConfig,
    id: `conn-burst-one-${runSuffix}`,
    artifactId: `conn-burst-one-${runSuffix}-artifact`,
  };
  const multiConfigs = [0, 1, 2].map((i) => ({
    ...baseConfig,
    id: `conn-burst-multi-${i}-${runSuffix}`,
    artifactId: `conn-burst-multi-${i}-${runSuffix}-artifact`,
  }));
  const cycleConfig = {
    ...baseConfig,
    id: `conn-two-cycles-${runSuffix}`,
    artifactId: `conn-two-cycles-${runSuffix}-artifact`,
  };

  let app: SyncServerInstance;
  let baseUrl = "";
  let token = "";
  let assertionPool: Pool;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
    await ensureDatabaseExists(connectionString);
    app = await run({
      port: 0,
      adminPassword: "admin1@",
      adminEmail: "admin@example.com",
      postgresUrl: connectionString,
    });
    const address = app.httpServer.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    for (const config of [burstConfig, ...multiConfigs, cycleConfig]) {
      await app.appConfigStore.saveConfig(config);
      await app.appInstanceStore.createAppInstance(config.id);
    }
    const login = await axios.post(baseUrl + "/api/users/login", {
      email: "admin@example.com",
      password: "admin1@",
    });
    token = login.data.token;
    assertionPool = new Pool({ connectionString });
  });

  afterAll(async () => {
    await assertionPool?.end().catch(() => undefined);
    if (app) {
      app.httpServer.closeAllConnections?.();
      await withDeadline(app.closeConnection(), 5000, "server close").catch(() => undefined);
    }
  });

  afterEach(async () => {
    await assertionPool
      .query("DELETE FROM conflicts WHERE tenant_id = ANY($1)", [[burstConfig.id, ...multiConfigs.map((c) => c.id), cycleConfig.id]])
      .catch(() => undefined);
  });

  it("finishes a transactional batch with a single pooled connection", async () => {
    const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 1500 });
    try {
      const event = makeEvent();
      const result = await withDeadline(
        processTransactionalBatch(pool, smallPoolTenant, [event]),
        4000,
        "single-connection batch",
      );
      expect(result).toEqual({ success: true, applied: 1, failed: [] });
      const rows = await pool.query(
        "SELECT guid FROM events WHERE tenant_id = $1 AND guid = $2",
        [smallPoolTenant, event.guid],
      );
      expect(rows.rowCount).toBe(1);
    } finally {
      await closePool(pool);
    }
  });

  it("rolls back a failed batch and returns its connection", async () => {
    const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 1500 });
    try {
      const valid = makeEvent();
      const invalid = makeEvent({ type: "unsupported-event-type" });
      const failed = await withDeadline(
        processTransactionalBatch(pool, smallPoolTenant, [valid, invalid]),
        4000,
        "failed batch",
      );
      expect(failed.success).toBe(false);
      expect(failed.applied).toBe(0);

      const rolledBack = await pool.query(
        "SELECT count(*)::int AS n FROM events WHERE tenant_id = $1 AND guid = $2",
        [smallPoolTenant, valid.guid],
      );
      expect(rolledBack.rows[0].n).toBe(0);

      const next = await withDeadline(
        processTransactionalBatch(pool, smallPoolTenant, [makeEvent()]),
        4000,
        "batch after rollback",
      );
      expect(next.success).toBe(true);
      expect(pool.waitingCount).toBe(0);
      expect(pool.totalCount).toBeLessThanOrEqual(1);
    } finally {
      await closePool(pool);
    }
  });

  it("returns an error promptly when PostgreSQL is unavailable", async () => {
    const pool = new Pool({
      connectionString: "postgresql://test:test@127.0.0.1:1/unavailable",
      max: 1,
      connectionTimeoutMillis: 1000,
    });
    try {
      const result = await withDeadline(
        processTransactionalBatch(pool, smallPoolTenant, [makeEvent()]),
        3000,
        "unavailable database batch",
      );
      expect(result.success).toBe(false);
      expect(result.failed.length).toBeGreaterThan(0);
      expect(result.failed[0].error).toBeTruthy();
    } finally {
      await closePool(pool);
    }
  });

  it("runs adapter initialization inside the injected transaction", async () => {
    const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 1500 });
    const tenantId = `conn-tx-${uuidv4()}`;
    try {
      const db = createDrizzleFromPool(pool);
      const event = makeEvent();
      await withDeadline(
        db.transaction(async (tx) => {
          const adapter = new PostgresEventStorageAdapter(pool, tenantId);
          adapter.setDrizzleInstance(tx as unknown as ReturnType<typeof createDrizzleFromPool>);
          const store = new EventStoreImpl(adapter);
          await store.initialize();
          await store.saveEvent(event);
        }),
        4000,
        "transaction adapter initialization",
      );

      const verifyAdapter = new PostgresEventStorageAdapter(pool, tenantId);
      const verifyStore = new EventStoreImpl(verifyAdapter);
      await withDeadline(verifyStore.initialize(), 4000, "verified transaction batch");
      const events = await verifyStore.getEvents();
      expect(events.map((row) => row.guid)).toEqual([event.guid]);
      expect(await verifyStore.verifyHashChain()).toBe(true);
    } finally {
      await closePool(pool);
    }
  });

  it("handles 10 simultaneous pushes to one program and keeps a valid hash chain", async () => {
    const base = Date.now() - 60_000;
    const events = Array.from({ length: 10 }, (_, i) =>
      makeEvent({
        data: { name: `Burst Person ${i}` },
        timestamp: new Date(base + i * 1000).toISOString(),
        syncLevel: SyncLevel.REMOTE,
      }),
    );

    const responses = await withDeadline(
      Promise.all(
        events.map((event) =>
          axios.post(
            `${baseUrl}/api/sync/push`,
            { events: [event], configId: burstConfig.id },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 4000 },
          ),
        ),
      ),
      8000,
      "single-program burst",
    );
    expect(responses.map((response) => response.status)).toEqual(Array(10).fill(200));
    expect(responses.every((response) => response.data.applied === 1)).toBe(true);

    const stored = await assertionPool.query(
      "SELECT guid FROM events WHERE tenant_id = $1",
      [burstConfig.id],
    );
    expect(stored.rowCount).toBe(10);
    expect(new Set(stored.rows.map((row) => row.guid))).toEqual(new Set(events.map((event) => event.guid)));

    const adapter = new PostgresEventStorageAdapter(connectionString, burstConfig.id);
    const store = new EventStoreImpl(adapter);
    try {
      const persistedAnchor = await adapter.getPersistedHashAnchor();
      await store.initialize();
      expect(persistedAnchor).toBe(`v3:${store.getLatestHash()}`);
      expect(await store.verifyHashChain()).toBe(true);
    } finally {
      await adapter.closeConnection();
    }
  });

  it("handles simultaneous pushes across several programs", async () => {
    const base = Date.now() - 60_000;
    const events = Array.from({ length: 10 }, (_, i) => {
      const config = multiConfigs[i % multiConfigs.length];
      return {
        configId: config.id,
        event: makeEvent({
          data: { name: `Multi Person ${i}` },
          timestamp: new Date(base + i * 1000).toISOString(),
          syncLevel: SyncLevel.REMOTE,
        }),
      };
    });

    const responses = await withDeadline(
      Promise.all(
        events.map(({ configId, event }) =>
          axios.post(
            `${baseUrl}/api/sync/push`,
            { events: [event], configId },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 4000 },
          ),
        ),
      ),
      8000,
      "multi-program burst",
    );
    expect(responses.every((response) => response.status === 200 && response.data.applied === 1)).toBe(true);

    const stored = await assertionPool.query(
      "SELECT tenant_id, count(*)::int AS n FROM events WHERE tenant_id = ANY($1) GROUP BY tenant_id ORDER BY tenant_id",
      [[burstConfig.id, ...multiConfigs.map((config) => config.id)]],
    );
    expect(stored.rows).toEqual([
      { tenant_id: multiConfigs[0].id, n: 4 },
      { tenant_id: multiConfigs[1].id, n: 3 },
      { tenant_id: multiConfigs[2].id, n: 3 },
      { tenant_id: burstConfig.id, n: 10 },
    ]);
  });

  it("delivers a burst across two pull cycles with duplicate warnings and advancing cursors", async () => {
    const base = Date.now() - 60_000;
    const burstEvents = Array.from({ length: 10 }, (_, i) =>
      makeEvent({
        data: { name: `Cycle Person ${i}` },
        timestamp: new Date(base + i * 1000).toISOString(),
        syncLevel: SyncLevel.REMOTE,
      }),
    );
    const responses = await withDeadline(
      Promise.all(
        burstEvents.map((event) =>
          axios.post(
            `${baseUrl}/api/sync/push`,
            { events: [event], configId: cycleConfig.id },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 4000 },
          ),
        ),
      ),
      8000,
      "cycle burst",
    );
    expect(responses.every((response) => response.status === 200)).toBe(true);

    const instance = await app.appInstanceStore.getAppInstance(cycleConfig.id);
    if (!instance) throw new Error("cycle instance missing");
    const duplicateA = makeEvent({
      data: { name: "Duplicate Name", age: 30, email: "same@example.com" },
      timestamp: new Date(base + 100_000).toISOString(),
      syncLevel: SyncLevel.LOCAL,
    });
    const duplicateB = makeEvent({
      data: { name: "Duplicate Name", age: 30, email: "same@example.com" },
      timestamp: new Date(base + 101_000).toISOString(),
      syncLevel: SyncLevel.LOCAL,
    });
    await instance.edm.submitForm(duplicateA);
    await instance.edm.submitForm(duplicateB);

    const expectedWarning = "Unresolved potential duplicates exist. Please review them on the admin page.";
    const waitForWarning = async () => {
      const deadline = Date.now() + 5000;
      for (;;) {
        const response = await axios.get(`${baseUrl}/api/sync/pull`, {
          params: { configId: cycleConfig.id, since: new Date(0).toISOString() },
          headers: { Authorization: `Bearer ${token}` },
          timeout: 4000,
        });
        if (Array.isArray(response.data.warnings) && response.data.warnings.includes(expectedWarning)) {
          return response;
        }
        if (Date.now() >= deadline) {
          throw new Error("Timed out waiting for the duplicate warning");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    const pull1 = await withDeadline(waitForWarning(), 7000, "duplicate warning");
    expect(pull1.status).toBe(200);
    expect(pull1.data.events).toHaveLength(10);
    expect(pull1.data.nextCursor).toBeTruthy();
    expect(pull1.data.warnings).toEqual([expectedWarning]);

    const pull2 = await withDeadline(
      axios.get(`${baseUrl}/api/sync/pull`, {
        params: { configId: cycleConfig.id, since: pull1.data.nextCursor },
        headers: { Authorization: `Bearer ${token}` },
        timeout: 4000,
      }),
      6000,
      "second pull cycle",
    );
    expect(pull2.status).toBe(200);
    expect(pull2.data.events).toHaveLength(2);
    expect(pull2.data.nextCursor).toBeNull();
    expect(pull2.data.warnings).toEqual([expectedWarning]);

    const delivered = [...pull1.data.events, ...pull2.data.events];
    const expected = [...burstEvents.map((event) => event.guid), duplicateA.guid, duplicateB.guid];
    expect(new Set(delivered.map((event: { guid: string }) => event.guid))).toEqual(new Set(expected));
    expect(delivered).toHaveLength(12);
    for (let i = 1; i < delivered.length; i++) {
      expect(delivered[i].timestamp.localeCompare(delivered[i - 1].timestamp)).toBeGreaterThanOrEqual(0);
    }
  });
});
