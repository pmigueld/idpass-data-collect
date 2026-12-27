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

import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import {
  EntityType,
  SyncLevel,
  validateExternalSyncConfig,
  type EventStore,
  type FormSubmission,
} from "@idpass/data-collect-core";
import { setCR } from "@idpass/adapter-openspp";
import "../syncServer";
import { createEntitiesRouter } from "../routes/entitiesRoute";
import { createSyncRouter } from "../routes/syncRoute";
import { createAppConfigRoutes } from "../routes/appConfigRoutes";
import { stripServerManagedEventFields } from "../utils/eventSanitize";
import { AppConfig, AppConfigStore, AppInstance, AppInstanceStore, Role, UserStore } from "../types";

const JWT_SECRET = "test-secret-cr-api";

const currentMembership = {
  getUser: async () => ({
    id: 1,
    email: "admin@example.com",
    role: Role.ADMIN,
    tenantIds: ["tenant-a", "tenant-b"],
  }),
} as never;

function makeInMemoryEventStore(): EventStore {
  const metadata = new Map<string, string>();
  return {
    getMetadataValue: async (key: string) => metadata.get(key) ?? null,
    setMetadataValue: async (key: string, value: string) => {
      metadata.set(key, value);
    },
    deleteMetadataValue: async (key: string) => {
      metadata.delete(key);
    },
    listMetadataKeys: async (prefix: string) =>
      Array.from(metadata.keys()).filter((k) => k.startsWith(prefix)),
  } as unknown as EventStore;
}

function makeAdminToken(tenantIds: string[] = ["tenant-a", "tenant-b"]): string {
  return jwt.sign(
    {
      id: 1,
      email: "admin@example.com",
      role: Role.ADMIN,
      tenantIds,
    },
    JWT_SECRET,
  );
}

describe("Change Request backend API & sanitization", () => {
  const origSecret = process.env.JWT_SECRET;

  beforeAll(() => {
    process.env.JWT_SECRET = JWT_SECRET;
  });

  afterAll(() => {
    if (origSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = origSecret;
    }
  });

  describe("stripServerManagedEventFields", () => {
    it("strips changeRequest and _changeRequest at top level and nested", () => {
      const event: FormSubmission = {
        guid: "evt-1",
        entityGuid: "ent-1",
        type: "update-individual",
        data: {
          firstName: "Amina",
          changeRequest: { reference: "FORGED", status: "applied" },
          _changeRequest: { status: "applied" },
          nested: { changeRequest: "forged" },
        },
        timestamp: "2026-05-15T00:00:00.000Z",
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      };

      const sanitized = stripServerManagedEventFields(event);
      expect(sanitized.data).toEqual({
        firstName: "Amina",
        nested: {},
      });
    });
  });

  describe("GET /api/entities and GET /api/entities/:guid", () => {
    it("hydrates read-only changeRequest metadata from tenant eventStore, strips internal fields, and isolates tenants", async () => {
      const eventStoreA = makeInMemoryEventStore();
      const eventStoreB = makeInMemoryEventStore();
      await setCR(eventStoreA, "ent-1", {
        reference: "CR/2026/00001",
        status: "pending",
        submittedAt: "2026-05-15T00:00:00.000Z",
        entityVersion: 2,
        detailHash: "deadbeef12345678",
      });

      const entityPair = {
        initial: {
          guid: "ent-1",
          id: "id-1",
          type: EntityType.Individual,
          version: 1,
          data: { firstName: "Amina", entityName: "individual" },
          lastUpdated: "2026-05-15T00:00:00.000Z",
        },
        modified: {
          guid: "ent-1",
          id: "id-1",
          type: EntityType.Individual,
          version: 1,
          data: { firstName: "Amina", entityName: "individual" },
          lastUpdated: "2026-05-15T00:00:00.000Z",
        },
      };

      const makeInstance = (configId: string, eventStore: EventStore) =>
        ({
          configId,
          config: { id: configId, name: configId },
          edm: {
            getAllEntities: async () => [entityPair],
            getEntity: async (guid: string) => {
              if (guid === "ent-1") return entityPair;
              throw new Error("not found");
            },
          },
          conflictStore: {} as AppInstance["conflictStore"],
          eventStore,
        }) as unknown as AppInstance;

      const appInstanceStore: AppInstanceStore = {
        initialize: async () => {},
        createAppInstance: async () => {
          throw new Error("not used");
        },
        updateAppInstance: async () => {},
        loadEntityData: async () => {},
        clearAppInstance: async () => {},
        clearStore: async () => {},
        closeConnection: async () => {},
        getAppInstance: async (configId = "default") => {
          if (configId === "tenant-a") return makeInstance("tenant-a", eventStoreA);
          if (configId === "tenant-b") return makeInstance("tenant-b", eventStoreB);
          return null;
        },
      };

      const app = express();
      app.use("/api/entities", createEntitiesRouter(appInstanceStore, currentMembership));
      const token = makeAdminToken(["tenant-a", "tenant-b"]);

      const listRes = await request(app)
        .get("/api/entities?configId=tenant-a")
        .set("Authorization", `Bearer ${token}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body).toHaveLength(1);
      expect(listRes.body[0].changeRequest).toEqual({
        reference: "CR/2026/00001",
        status: "pending",
        submittedAt: "2026-05-15T00:00:00.000Z",
      });
      expect(listRes.body[0].changeRequest.detailHash).toBeUndefined();
      expect(listRes.body[0].changeRequest.entityVersion).toBeUndefined();
      expect(listRes.body[0].data.changeRequest).toBeUndefined();

      const detailRes = await request(app)
        .get("/api/entities/ent-1?configId=tenant-a")
        .set("Authorization", `Bearer ${token}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.changeRequest).toEqual({
        reference: "CR/2026/00001",
        status: "pending",
        submittedAt: "2026-05-15T00:00:00.000Z",
      });
      expect(detailRes.body.changeRequest.detailHash).toBeUndefined();
      expect(detailRes.body.changeRequest.entityVersion).toBeUndefined();
      expect(detailRes.body.data.changeRequest).toBeUndefined();

      // Cross-tenant isolation: Tenant B must not see Tenant A's CR metadata
      const listResB = await request(app)
        .get("/api/entities?configId=tenant-b")
        .set("Authorization", `Bearer ${token}`);
      expect(listResB.status).toBe(200);
      expect(listResB.body[0].changeRequest).toBeNull();

      const detailResB = await request(app)
        .get("/api/entities/ent-1?configId=tenant-b")
        .set("Authorization", `Bearer ${token}`);
      expect(detailResB.status).toBe(200);
      expect(detailResB.body.changeRequest).toBeNull();
    });
  });

  describe("GET /api/sync/status", () => {
    it("returns tenant-isolated changeRequests summary counts", async () => {
      const storeA = makeInMemoryEventStore();
      const storeB = makeInMemoryEventStore();

      await setCR(storeA, "e1", { reference: "CR/A/1", status: "pending" });
      await setCR(storeA, "e2", { reference: "CR/A/2", status: "draft" });
      await setCR(storeA, "e3", { reference: "CR/A/3", status: "rejected", rejectionReason: "bad" });
      await setCR(storeA, "e4", { reference: "CR/A/4", status: "applied" });

      await setCR(storeB, "e9", { reference: "CR/B/1", status: "approved" });

      const instances: Record<string, AppInstance> = {
        "tenant-a": {
          configId: "tenant-a",
          config: { id: "tenant-a", name: "A" },
          edm: { isExternalSyncing: () => false },
          conflictStore: {},
          eventStore: storeA,
        } as unknown as AppInstance,
        "tenant-b": {
          configId: "tenant-b",
          config: { id: "tenant-b", name: "B" },
          edm: { isExternalSyncing: () => false },
          conflictStore: {},
          eventStore: storeB,
        } as unknown as AppInstance,
      };

      const appInstanceStore = {
        getAppInstance: async (id = "default") => instances[id] ?? null,
      } as unknown as AppInstanceStore;

      const app = express();
      app.use("/api/sync", createSyncRouter(appInstanceStore, currentMembership));
      const token = makeAdminToken(["tenant-a", "tenant-b"]);

      const resA = await request(app)
        .get("/api/sync/status?configId=tenant-a")
        .set("Authorization", `Bearer ${token}`);
      expect(resA.status).toBe(200);
      expect(resA.body.changeRequests).toEqual({
        pending: 1,
        inFlight: 2,
        revisionNeeded: 1,
      });

      const resB = await request(app)
        .get("/api/sync/status?configId=tenant-b")
        .set("Authorization", `Bearer ${token}`);
      expect(resB.status).toBe(200);
      expect(resB.body.changeRequests).toEqual({
        pending: 0,
        inFlight: 1,
        revisionNeeded: 0,
      });
    });
  });

  describe("POST /api/apps submitVia validation", () => {
    function buildAppConfigApp() {
      const saved: AppConfig[] = [];
      const appConfigStore: AppConfigStore = {
        initialize: async () => {},
        getConfigs: async () => saved,
        getConfig: async (id: string) => {
          const found = saved.find((c) => c.id === id);
          if (!found) throw new Error("not found");
          return found;
        },
        getConfigByArtifactId: async () => {
          throw new Error("not used");
        },
        saveConfig: async (cfg: AppConfig) => {
          saved.push(cfg);
        },
        updateConfig: async (id, update) => {
          saved.push(update(saved.find((c) => c.id === id) ?? null));
        },
        archiveConfig: async () => {},
        restoreConfig: async () => {},
        deleteConfig: async () => {},
        clearStore: async () => {},
        closeConnection: async () => {},
      };
      const appInstanceStore: AppInstanceStore = {
        initialize: async () => {},
        createAppInstance: async () => ({} as AppInstance),
        updateAppInstance: async () => {},
        loadEntityData: async () => {},
        getAppInstance: async () => null,
        clearAppInstance: async () => {},
        clearStore: async () => {},
        closeConnection: async () => {},
      };
      const userStore = {
        getUser: async () => ({
          id: 1,
          email: "admin@example.com",
          role: Role.ADMIN,
          tenantIds: ["prog-1", "prog-2"],
        }),
        getUserById: async () => ({
          id: 1,
          email: "admin@example.com",
          role: Role.ADMIN,
          tenantIds: ["prog-1", "prog-2"],
        }),
      } as unknown as UserStore;

      const app = express();
      app.use("/api/apps", createAppConfigRoutes(appConfigStore, appInstanceStore, userStore));
      return app;
    }

    it("rejects invalid submitVia on openspp-v2-adapter with HTTP 400", async () => {
      const app = buildAppConfigApp();
      const token = makeAdminToken(["prog-1"]);
      const invalidPayload = JSON.stringify({
        id: "prog-1",
        name: "Program 1",
        externalSync: {
          type: "openspp-v2-adapter",
          url: "https://openspp.example.org",
          adapterConfig: {
            clientId: "cid",
            clientSecret: "csec",
            submitVia: "invalid-mode",
          },
        },
      });

      const res = await request(app)
        .post("/api/apps")
        .set("Authorization", `Bearer ${token}`)
        .attach("config", Buffer.from(invalidPayload), "config.json");

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/submitVia/i);
    });

    it("accepts valid submitVia='change-request' on openspp-v2-adapter", async () => {
      const app = buildAppConfigApp();
      const token = makeAdminToken(["prog-2"]);
      const validPayload = JSON.stringify({
        id: "prog-2",
        name: "Program 2",
        externalSync: {
          type: "openspp-v2-adapter",
          url: "https://openspp.example.org",
          adapterConfig: {
            clientId: "cid",
            clientSecret: "csec",
            submitVia: "change-request",
          },
        },
      });

      const res = await request(app)
        .post("/api/apps")
        .set("Authorization", `Bearer ${token}`)
        .attach("config", Buffer.from(validPayload), "config.json");

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("success");
    });

    it("validateExternalSyncConfig runs cleanly with registered openspp-v2-adapter (no TypeError)", () => {
      const ok = validateExternalSyncConfig({
        type: "openspp-v2-adapter",
        url: "https://openspp.example.org",
        adapterConfig: { clientId: "cid", clientSecret: "csec", submitVia: "change-request" },
      });
      expect(ok.valid).toBe(true);

      const bad = validateExternalSyncConfig({
        type: "openspp-v2-adapter",
        url: "https://openspp.example.org",
        adapterConfig: { clientId: "cid", clientSecret: "csec", submitVia: "bogus" },
      });
      expect(bad.valid).toBe(false);
    });

    it("rejects invalid top-level externalSync.submitVia and legacy extraFields submitVia with HTTP 400", async () => {
      const app = buildAppConfigApp();
      const token = makeAdminToken(["prog-1"]);

      const topLevelBad = JSON.stringify({
        id: "prog-1",
        name: "Program 1",
        externalSync: {
          type: "openspp-v2-adapter",
          url: "https://openspp.example.org",
          submitVia: "nope",
        },
      });
      const res1 = await request(app)
        .post("/api/apps")
        .set("Authorization", `Bearer ${token}`)
        .attach("config", Buffer.from(topLevelBad), "config.json");
      expect(res1.status).toBe(400);

      const extraFieldsBad = JSON.stringify({
        id: "prog-1",
        name: "Program 1",
        externalSync: {
          type: "openspp-v2-adapter",
          url: "https://openspp.example.org",
          extraFields: [{ name: "submitVia", value: "nope" }],
        },
      });
      const res2 = await request(app)
        .post("/api/apps")
        .set("Authorization", `Bearer ${token}`)
        .attach("config", Buffer.from(extraFieldsBad), "config.json");
      expect(res2.status).toBe(400);
    });

    it("PUT /api/apps/:id rejects invalid submitVia with 400 and accepts direct / change-request", async () => {
      const app = buildAppConfigApp();
      const token = makeAdminToken(["prog-2"]);

      // Seed prog-2 first
      const seedPayload = JSON.stringify({
        id: "prog-2",
        name: "Program 2",
        externalSync: {
          type: "openspp-v2-adapter",
          url: "https://openspp.example.org",
          adapterConfig: { clientId: "cid", clientSecret: "csec", submitVia: "direct" },
        },
      });
      const seedRes = await request(app)
        .post("/api/apps")
        .set("Authorization", `Bearer ${token}`)
        .attach("config", Buffer.from(seedPayload), "config.json");
      expect(seedRes.status).toBe(200);

      // PUT with invalid submitVia -> 400
      const badPut = JSON.stringify({
        id: "prog-2",
        name: "Program 2",
        externalSync: {
          type: "openspp-v2-adapter",
          url: "https://openspp.example.org",
          adapterConfig: { clientId: "cid", clientSecret: "csec", submitVia: "bad" },
        },
      });
      const badRes = await request(app)
        .put("/api/apps/prog-2")
        .set("Authorization", `Bearer ${token}`)
        .attach("config", Buffer.from(badPut), "config.json");
      expect(badRes.status).toBe(400);

      // PUT with valid change-request -> 200
      const goodPut = JSON.stringify({
        id: "prog-2",
        name: "Program 2",
        externalSync: {
          type: "openspp-v2-adapter",
          url: "https://openspp.example.org",
          adapterConfig: { clientId: "cid", clientSecret: "csec", submitVia: "change-request" },
        },
      });
      const goodRes = await request(app)
        .put("/api/apps/prog-2")
        .set("Authorization", `Bearer ${token}`)
        .attach("config", Buffer.from(goodPut), "config.json");
      expect(goodRes.status).toBe(200);
    });
  });
});
