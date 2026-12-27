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
import { AppConfig, AppConfigStore, AppInstanceStore, EntityForm, Role } from "../../types";
import { FORM_VERSION_MAX_LENGTH } from "../../utils/entityFormVersions";
import { bumpFormVersion, computeFormHash } from "@idpass/data-collect-core";
import { getPublicArtifactPaths } from "../../utils/publicArtifacts";

// Every save also draws a QR image. That is slow, and these tests only read the published JSON.
jest.mock("qrcode", () => ({ toFile: async () => undefined }));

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
    updateConfig: async (id, update) => {
      configs.set(id, JSON.parse(JSON.stringify(update(configs.get(id) ?? null))));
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

const PROGRAM_ID = "prog";

/** A form whose definition is identified by its field keys. */
const makeForm = (name: string, fields: string[], extra: Partial<EntityForm> = {}): EntityForm => ({
  id: name,
  name,
  title: name,
  entityType: "individual",
  formio: { components: fields.map((key) => ({ key, type: "textfield" })) },
  ...extra,
});

/** The form saved under the next patch version of `previous`. */
const bumpFrom = (previous: EntityForm, form: EntityForm): EntityForm => ({
  ...form,
  version: bumpFormVersion(previous.version, computeFormHash(form)),
});

const versionsOf = (forms: EntityForm[] | null | undefined) => (forms ?? []).map((form) => form.version);

describe("Form config versioning routes", () => {
  const token = makeAdminToken();
  let store: AppConfigStore;
  let app: express.Express;
  const createdArtifactIds = new Set<string>();

  const send = async (method: "post" | "put", config: Record<string, unknown>) => {
    const agent = request(app);
    const response = await (method === "post" ? agent.post("/api/apps") : agent.put(`/api/apps/${PROGRAM_ID}`))
      .set("Authorization", `Bearer ${token}`)
      .attach("config", Buffer.from(JSON.stringify({ id: PROGRAM_ID, name: "Program", ...config })), {
        filename: "config.json",
        contentType: "application/json",
      });
    if (response.body.artifactId) createdArtifactIds.add(response.body.artifactId);
    return response;
  };

  /** Creates the program and returns its forms as stored. */
  const createProgram = async (...forms: EntityForm[]): Promise<EntityForm[]> => {
    const response = await send("post", { entityForms: forms });
    expect(response.status).toBe(200);
    return (await store.getConfig(PROGRAM_ID)).entityForms!;
  };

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

  describe("changing a form", () => {
    test("a new program gets a version and a hash derived from each definition", async () => {
      const form = makeForm("individual", ["firstName"]);

      const [stored] = await createProgram({ ...form, formHash: "not-the-real-hash" });

      expect(stored.formHash).toBe(computeFormHash(form));
      expect(stored.version).toBe(`1.0.0+${computeFormHash(form).slice(0, 8)}`);
    });

    test.each([
      ["keeps its version", (v1: EntityForm) => v1.version],
      ["omits its version", () => undefined],
    ])("PUT rejects a changed form that %s", async (_label, versionFor) => {
      const [v1] = await createProgram(makeForm("individual", ["firstName"]));

      const response = await send("put", {
        entityForms: [makeForm("individual", ["firstName", "lastName"], { version: versionFor(v1) })],
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Form 'individual' changed without bumping version");
      expect((await store.getConfig(PROGRAM_ID)).entityForms).toEqual([v1]);
    });

    test("PUT archives the version that a bumped form replaces and publishes it", async () => {
      const [v1] = await createProgram(makeForm("individual", ["firstName"]));
      const v2 = bumpFrom(v1, makeForm("individual", ["firstName", "lastName"]));

      expect((await send("put", { entityForms: [v2] })).status).toBe(200);

      const saved = await store.getConfig(PROGRAM_ID);
      expect(versionsOf(saved.entityForms)).toEqual([v2.version]);
      expect(saved.entityFormHistory).toEqual([{ ...v1, archivedAt: expect.any(String) }]);

      const { jsonPath } = getPublicArtifactPaths(saved.artifactId!);
      const artifact = JSON.parse(await fs.readFile(jsonPath, "utf-8"));
      expect(versionsOf(artifact.entityFormHistory)).toEqual([v1.version]);
    });

    test("PUT leaves an unchanged form alone, with or without its version", async () => {
      const [v1] = await createProgram(makeForm("individual", ["firstName"]));

      expect((await send("put", { entityForms: [v1] })).status).toBe(200);
      expect((await send("put", { entityForms: [makeForm("individual", ["firstName"])] })).status).toBe(200);

      const saved = await store.getConfig(PROGRAM_ID);
      expect(versionsOf(saved.entityForms)).toEqual([v1.version]);
      expect(saved.entityFormHistory).toBeUndefined();
    });

    test("PUT without forms keeps the stored forms and their history", async () => {
      const [v1] = await createProgram(makeForm("individual", ["firstName"]));
      const v2 = bumpFrom(v1, makeForm("individual", ["firstName", "lastName"]));
      await send("put", { entityForms: [v2] });

      expect((await send("put", { description: "Only the description changed" })).status).toBe(200);

      const saved = await store.getConfig(PROGRAM_ID);
      expect(versionsOf(saved.entityForms)).toEqual([v2.version]);
      expect(versionsOf(saved.entityFormHistory)).toEqual([v1.version]);
    });

    test("a form stored before versioning is archived as 1.0.0", async () => {
      const legacy = makeForm("individual", ["firstName"]);
      await store.saveConfig({ id: PROGRAM_ID, name: "Program", entityForms: [legacy] } as AppConfig);
      const edited = bumpFrom({ ...legacy, version: "1.0.0" }, makeForm("individual", ["lastName"]));

      expect((await send("put", { entityForms: [edited] })).status).toBe(200);

      const saved = await store.getConfig(PROGRAM_ID);
      expect(edited.version).toMatch(/^1\.0\.1\+[0-9a-f]{8}$/);
      expect(versionsOf(saved.entityForms)).toEqual([edited.version]);
      expect(versionsOf(saved.entityFormHistory)).toEqual([`1.0.0+${computeFormHash(legacy).slice(0, 8)}`]);
    });
  });

  describe("history integrity", () => {
    test("PUT rejects an archived version for a different definition", async () => {
      const [v1] = await createProgram(makeForm("individual", ["firstName"]));
      const v2 = bumpFrom(v1, makeForm("individual", ["firstName", "lastName"]));
      await send("put", { entityForms: [v2] });

      const response = await send("put", {
        entityForms: [makeForm("individual", ["somethingElse"], { version: v1.version })],
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain(`version '${v1.version}' already exists in history`);
      expect(versionsOf((await store.getConfig(PROGRAM_ID)).entityForms)).toEqual([v2.version]);
    });

    test("PUT accepts going back to an archived version with its own definition", async () => {
      const [v1] = await createProgram(makeForm("individual", ["firstName"]));
      const v2 = bumpFrom(v1, makeForm("individual", ["firstName", "lastName"]));
      await send("put", { entityForms: [v2] });

      expect((await send("put", { entityForms: [v1] })).status).toBe(200);

      const saved = await store.getConfig(PROGRAM_ID);
      expect(versionsOf(saved.entityForms)).toEqual([v1.version]);
      expect(versionsOf(saved.entityFormHistory)).toEqual([v2.version]);
    });

    test("history sent by a client cannot replace what the server archives", async () => {
      const [v1] = await createProgram(makeForm("individual", ["firstName"]));
      const v2 = bumpFrom(v1, makeForm("individual", ["firstName", "lastName"]));
      const forged = { ...makeForm("individual", ["forged"]), version: v1.version, formHash: v1.formHash };

      expect((await send("put", { entityForms: [v2], entityFormHistory: [forged] })).status).toBe(200);

      const saved = await store.getConfig(PROGRAM_ID);
      expect(saved.entityFormHistory).toHaveLength(1);
      expect(saved.entityFormHistory![0].formio).toEqual(v1.formio);
    });

    test("an imported program keeps the history it brings, with recomputed hashes", async () => {
      const old = makeForm("individual", ["firstName"], { version: "1.0.0", formHash: "stale" });

      const response = await send("post", {
        entityForms: [makeForm("individual", ["lastName"], { version: "2.0.0" })],
        entityFormHistory: [old],
      });

      expect(response.status).toBe(200);
      const saved = await store.getConfig(PROGRAM_ID);
      expect(versionsOf(saved.entityForms)).toEqual(["2.0.0"]);
      expect(saved.entityFormHistory).toEqual([{ ...old, formHash: computeFormHash(old) }]);
    });

    test("a removed form is archived, and adding it back restores its version", async () => {
      const [individual, visit] = await createProgram(
        makeForm("individual", ["firstName"]),
        makeForm("visit", ["date"]),
      );

      expect((await send("put", { entityForms: [individual] })).status).toBe(200);
      const removed = await store.getConfig(PROGRAM_ID);
      expect(versionsOf(removed.entityForms)).toEqual([individual.version]);
      expect(removed.entityFormHistory!.map((form) => form.name)).toEqual(["visit"]);

      expect((await send("put", { entityForms: [individual, visit] })).status).toBe(200);
      const restored = await store.getConfig(PROGRAM_ID);
      expect(versionsOf(restored.entityForms)).toEqual([individual.version, visit.version]);
      expect(restored.entityFormHistory).toBeUndefined();
    });
  });

  describe("uploading over an existing program", () => {
    test("POST keeps the history and gives a changed form the next version", async () => {
      const [v1] = await createProgram(makeForm("individual", ["firstName"]));
      const changed = makeForm("individual", ["firstName", "lastName"]);

      // The second identical upload must not create another version.
      for (let upload = 0; upload < 2; upload++) {
        expect((await send("post", { entityForms: [changed] })).status).toBe(200);
        const saved = await store.getConfig(PROGRAM_ID);
        expect(versionsOf(saved.entityForms)).toEqual([bumpFrom(v1, changed).version]);
        expect(versionsOf(saved.entityFormHistory)).toEqual([v1.version]);
      }
    });
  });

  describe("what an upload says about versions it assigned", () => {
    const v1Form = makeForm("individual", ["firstName"]);
    const changed = makeForm("individual", ["firstName", "lastName"]);
    const added = makeForm("visit", ["date"]);

    test("a new program lists its first versions without a warning", async () => {
      const response = await send("post", { version: "1.0.0", entityForms: [v1Form] });

      const [stored] = (await store.getConfig(PROGRAM_ID)).entityForms!;
      expect(response.body.assignedFormVersions).toEqual([{ name: "individual", version: stored.version }]);
      expect(response.body.warnings).toBeUndefined();
    });

    test.each([
      ["the same", "1.0.0", true],
      ["a lower", "0.9.0", true],
      ["a higher", "1.0.1", false],
    ])("changed forms with %s program version", async (_label, version, warns) => {
      await send("post", { version: "1.0.0", entityForms: [v1Form] });
      const previousVersion = (await store.getConfig(PROGRAM_ID)).entityForms![0].version;

      const response = await send("post", { version, entityForms: [changed, added] });

      const [individual, visit] = (await store.getConfig(PROGRAM_ID)).entityForms!;
      expect(response.body.assignedFormVersions).toEqual([
        { name: "individual", version: individual.version, previousVersion },
        { name: "visit", version: visit.version },
      ]);
      expect(response.body.warnings ?? []).toEqual(
        warns ? [expect.stringContaining(`program version ${version} is not newer`)] : [],
      );
    });

    test("an unchanged upload assigns nothing", async () => {
      await send("post", { version: "1.0.0", entityForms: [v1Form] });

      const response = await send("post", { version: "1.0.0", entityForms: [v1Form] });

      expect(response.body).not.toHaveProperty("assignedFormVersions");
      expect(response.body).not.toHaveProperty("warnings");
    });
  });

  describe("versions the server assigns", () => {
    const first = makeForm("individual", ["first"]);
    const middle = makeForm("individual", ["middle"], { version: "1.0.0" });
    const second = makeForm("individual", ["second"]);
    const hash8 = computeFormHash(second).slice(0, 8);

    /** Every stored definition by version. */
    const definitions = async () => {
      const { entityForms, entityFormHistory } = await store.getConfig(PROGRAM_ID);
      return Object.fromEntries([...entityForms!, ...(entityFormHistory ?? [])].map((form) => [form.version, form.formio]));
    };

    test("skip a version that an archived definition already has", async () => {
      const taken = bumpFormVersion("1.0.0", computeFormHash(second));
      await send("post", { entityForms: [{ ...first, version: taken }] });
      await send("post", { entityForms: [middle] });

      const response = await send("post", { entityForms: [second] });

      expect(response.status).toBe(200);
      expect(response.body.assignedFormVersions).toEqual([
        { name: "individual", version: `1.0.2+${hash8}`, previousVersion: "1.0.0" },
      ]);
      expect(await definitions()).toEqual({
        [taken]: first.formio,
        "1.0.0": middle.formio,
        [`1.0.2+${hash8}`]: second.formio,
      });
    });

    test("skip a version that the uploaded history already has", async () => {
      const taken = `1.0.0+${hash8}`;

      const response = await send("post", {
        entityForms: [second],
        entityFormHistory: [{ ...first, version: taken, formHash: "x" }],
      });

      expect(response.status).toBe(200);
      expect(await definitions()).toEqual({ [taken]: first.formio, [`1.0.1+${hash8}`]: second.formio });
    });

    test("are refused when a version that is not semver leaves no free one", async () => {
      await send("post", { entityForms: [{ ...first, version: `beta+${hash8}` }] });
      await send("post", { entityForms: [{ ...middle, version: "beta" }] });
      const before = await store.getConfig(PROGRAM_ID);

      const response = await send("post", { entityForms: [second] });

      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/already belongs to a different definition/);
      expect(await store.getConfig(PROGRAM_ID)).toEqual(before);
    });

    test("may use the full length that sync accepts, and no more", async () => {
      const fits = "x".repeat(FORM_VERSION_MAX_LENGTH - `+${hash8}`.length);
      for (const [version, status] of [[fits, 200], [`${fits}x`, 400]] as const) {
        await store.clearStore();
        await send("post", { entityForms: [{ ...first, version }] });
        expect((await send("post", { entityForms: [second] })).status).toBe(status);
        expect(versionsOf((await store.getConfig(PROGRAM_ID)).entityForms)).toEqual([
          status === 200 ? `${fits}+${hash8}` : version,
        ]);
      }
    });
  });

  describe("input limits", () => {
    const form = makeForm("individual", ["firstName"]);
    const tooLong = "1".repeat(FORM_VERSION_MAX_LENGTH + 1);

    test.each([
      ["a blank history version", { entityForms: [form], entityFormHistory: [{ ...form, version: " ", formHash: "x" }] }],
      ["an overlong history version", { entityForms: [form], entityFormHistory: [{ ...form, version: tooLong, formHash: "x" }] }],
      ["an overlong form version", { entityForms: [{ ...form, version: tooLong }] }],
    ])("POST rejects %s", async (_label, config) => {
      const response = await send("post", config);

      expect(response.status).toBe(400);
      await expect(store.getConfig(PROGRAM_ID)).rejects.toThrow("not found");
    });
  });
});
