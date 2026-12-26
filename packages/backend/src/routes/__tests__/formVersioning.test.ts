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
import fs from "fs/promises";
import jwt from "jsonwebtoken";
import { createAppConfigRoutes } from "../appConfigRoutes";
import { errorHandler } from "../../middlewares/errorHandlers";
import { AppConfig, AppConfigStore, AppInstanceStore, Role } from "../../types";
import { bumpFormVersion, computeFormHash } from "@idpass/data-collect-core";
import { getPublicArtifactPaths } from "../../utils/publicArtifacts";

function makeAdminToken(): string {
  const secret = process.env.JWT_SECRET || "test-jwt-secret-for-unit-tests";
  process.env.JWT_SECRET = secret;
  return jwt.sign({ id: 1, email: "admin@test.local", role: Role.ADMIN, tenantIds: [] }, secret);
}

function createInMemoryAppConfigStore(): AppConfigStore {
  const configs = new Map<string, AppConfig>();
  return {
    initialize: async () => undefined,
    getConfigs: async () => Array.from(configs.values()),
    getConfig: async (id: string) => {
      const cfg = configs.get(id);
      if (!cfg) throw new Error(`Config with id ${id} not found`);
      return JSON.parse(JSON.stringify(cfg));
    },
    getConfigByArtifactId: async (artifactId: string) => {
      const found = Array.from(configs.values()).find((c) => c.artifactId === artifactId);
      if (!found) throw new Error(`Config with artifact id ${artifactId} not found`);
      return JSON.parse(JSON.stringify(found));
    },
    saveConfig: async (config: AppConfig) => {
      configs.set(config.id, JSON.parse(JSON.stringify(config)));
    },
    archiveConfig: async () => undefined,
    restoreConfig: async () => undefined,
    deleteConfig: async (id: string) => {
      configs.delete(id);
    },
    clearStore: async () => configs.clear(),
    closeConnection: async () => undefined,
  };
}

function createMockAppInstanceStore(): AppInstanceStore {
  return {
    initialize: async () => undefined,
    createAppInstance: async () => ({} as never),
    updateAppInstance: async () => undefined,
    loadEntityData: async () => undefined,
    getAppInstance: async () => null,
    clearAppInstance: async () => undefined,
    clearStore: async () => undefined,
    closeConnection: async () => undefined,
  };
}

describe("Form config versioning routes", () => {
  const token = makeAdminToken();
  let store: AppConfigStore;
  let app: express.Express;
  const createdArtifactIds: string[] = [];

  beforeEach(() => {
    store = createInMemoryAppConfigStore();
    app = express();
    app.use(express.json());
    app.use("/api/apps", createAppConfigRoutes(store, createMockAppInstanceStore()));
    app.use(errorHandler);
  });

  afterAll(async () => {
    for (const artifactId of createdArtifactIds) {
      const { jsonPath, qrPath } = getPublicArtifactPaths(artifactId);
      await fs.unlink(jsonPath).catch(() => {});
      await fs.unlink(qrPath).catch(() => {});
    }
  });

  test("POST /api/apps initializes formHash and version, PUT rejects unbumped change and archives bumped change", async () => {
    const v1Form = {
      id: "individual",
      name: "individual",
      title: "Individual",
      entityType: "individual" as const,
      formio: { components: [{ key: "firstName", type: "textfield" }] },
    };

    const initialConfig = {
      id: "prog-v1",
      name: "Program V1",
      version: "1.0.0",
      entityForms: [v1Form],
    };

    const postRes = await request(app)
      .post("/api/apps")
      .set("Authorization", `Bearer ${token}`)
      .attach("config", Buffer.from(JSON.stringify(initialConfig)), {
        filename: "config.json",
        contentType: "application/json",
      });

    expect(postRes.status).toBe(200);
    if (postRes.body.artifactId) createdArtifactIds.push(postRes.body.artifactId);

    const savedV1 = await store.getConfig("prog-v1");
    const expectedHash1 = computeFormHash(v1Form);
    expect(savedV1.entityForms?.[0].formHash).toBe(expectedHash1);
    expect(savedV1.entityForms?.[0].version).toBe(`1.0.0+${expectedHash1.slice(0, 8)}`);

    // Attempt PUT with modified form schema but SAME version -> 400
    const v2FormUnbumped = {
      ...savedV1.entityForms![0],
      formio: {
        components: [
          { key: "firstName", type: "textfield" },
          { key: "lastName", type: "textfield" },
        ],
      },
    };

    const unbumpedRes = await request(app)
      .put("/api/apps/prog-v1")
      .set("Authorization", `Bearer ${token}`)
      .attach("config", Buffer.from(JSON.stringify({ ...savedV1, entityForms: [v2FormUnbumped] })), {
        filename: "config.json",
        contentType: "application/json",
      });

    expect(unbumpedRes.status).toBe(400);
    expect(unbumpedRes.body.error).toContain("Form 'individual' changed without bumping version");

    // Now PUT with bumped version -> 200 and old form archived into entityFormHistory
    const expectedHash2 = computeFormHash(v2FormUnbumped);
    const v2Version = bumpFormVersion(savedV1.entityForms![0].version, expectedHash2, "patch");
    const v2FormBumped = {
      ...v2FormUnbumped,
      version: v2Version,
      formHash: expectedHash2,
    };

    const bumpedRes = await request(app)
      .put("/api/apps/prog-v1")
      .set("Authorization", `Bearer ${token}`)
      .attach(
        "config",
        Buffer.from(JSON.stringify({ ...savedV1, version: "1.0.1", entityForms: [v2FormBumped] })),
        {
          filename: "config.json",
          contentType: "application/json",
        },
      );

    expect(bumpedRes.status).toBe(200);

    const savedV2 = await store.getConfig("prog-v1");
    expect(savedV2.entityForms?.[0].version).toBe(v2Version);
    expect(savedV2.entityFormHistory).toHaveLength(1);
    expect(savedV2.entityFormHistory?.[0].version).toBe(savedV1.entityForms?.[0].version);
    expect(savedV2.entityFormHistory?.[0].formHash).toBe(expectedHash1);

    // Public artifact includes entityFormHistory
    const { jsonPath } = getPublicArtifactPaths(savedV2.artifactId!);
    const artifactJson = JSON.parse(await fs.readFile(jsonPath, "utf-8"));
    expect(artifactJson.entityFormHistory).toHaveLength(1);
    expect(artifactJson.entityFormHistory[0].version).toBe(savedV1.entityForms?.[0].version);
  });
});
