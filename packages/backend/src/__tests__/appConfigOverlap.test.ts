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
import fs from "fs/promises";
import request from "supertest";
import jwt from "jsonwebtoken";
import { Client } from "pg";
import { bumpFormVersion, computeFormHash } from "@idpass/data-collect-core";
import { createAppConfigRoutes } from "../routes/appConfigRoutes";
import { errorHandler } from "../middlewares/errorHandlers";
import { AppConfigStoreImpl } from "../stores/AppConfigStore";
import { AppConfig, AppInstanceStore, EntityForm, Role } from "../types";
import { generatePublicArtifacts } from "../utils/publicArtifacts";
import { describeIfPostgres, ensureDatabaseExists, getConnectionString } from "./helpers/testDb";

jest.mock("../utils/publicArtifacts", () => ({
  generatePublicArtifacts: jest.fn(async () => undefined),
  getPublicArtifactPaths: jest.fn(),
  resolvePublicBaseUrl: jest.fn(() => "http://localhost:3000"),
}));

const connectionString = getConnectionString("app_config_overlap");
const ID = "prog";

const makeForm = (...fields: string[]): EntityForm => ({
  id: "person",
  name: "person",
  title: "Person",
  entityType: "individual",
  formio: { components: fields.map((key) => ({ key, type: "textfield" })) },
});

const nextVersion = (previous: string, form: EntityForm): EntityForm => ({
  ...form,
  version: bumpFormVersion(previous, computeFormHash(form)),
});

describeIfPostgres("Overlapping saves of one program config", () => {
  let store: AppConfigStoreImpl;
  let blocker: Client;
  let app: express.Express;
  let token: string;
  const updateAppInstance = jest.fn();

  const upload = (method: "post" | "put", config: Partial<AppConfig>) =>
    (method === "post" ? request(app).post("/api/apps") : request(app).put(`/api/apps/${ID}`))
      .set("Authorization", `Bearer ${token}`)
      .attach("config", Buffer.from(JSON.stringify({ id: ID, name: "Program", ...config })), {
        filename: "config.json",
        contentType: "application/json",
      });

  const patch = (section: string, value: unknown) =>
    request(app)
      .patch(`/api/apps/${ID}/${section}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ [section]: value });

  /** Waits until `count` saves are held back by a lock. */
  const waitForBlockedSaves = async (count: number) => {
    for (;;) {
      const { rows } = await blocker.query(
        `SELECT count(*)::int AS blocked FROM pg_locks
         WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      if (rows[0].blocked >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  /**
   * Runs the saves so that they really overlap, in the given order. No write goes through until every
   * save is waiting, by which time a save that reads without locking has read the old config.
   */
  const saveTogether = async (...saves: Array<() => request.Test>): Promise<request.Response[]> => {
    await blocker.query("BEGIN");
    try {
      await blocker.query("LOCK TABLE app_configs IN SHARE MODE");
      const responses: Array<Promise<request.Response>> = [];
      for (const save of saves) {
        responses.push(save().then((response) => response));
        await waitForBlockedSaves(responses.length);
      }
      await blocker.query("COMMIT");
      return await Promise.all(responses);
    } finally {
      await blocker.query("ROLLBACK");
    }
  };

  const storedVersions = async () => {
    const config = await store.getConfig(ID);
    const versions = (forms?: Array<{ version?: string }> | null) => (forms ?? []).map((form) => form.version);
    return { config, active: versions(config.entityForms), archived: versions(config.entityFormHistory) };
  };

  const createProgram = async (): Promise<string> => {
    expect((await upload("post", { version: "1.0.0", entityForms: [makeForm("name")] })).status).toBe(200);
    return (await store.getConfig(ID)).entityForms![0].version!;
  };

  beforeAll(async () => {
    process.env.JWT_SECRET ||= "test-secret-app-config-overlap-32chars!!";
    token = jwt.sign({ id: 1, email: "admin@test.local", role: Role.ADMIN, tenantIds: [] }, process.env.JWT_SECRET);
    await ensureDatabaseExists(connectionString);
    store = new AppConfigStoreImpl(connectionString);
    await store.initialize();
    blocker = new Client({ connectionString });
    await blocker.connect();

    const instances = {
      createAppInstance: async () => undefined,
      loadEntityData: async () => undefined,
      updateAppInstance,
    } as unknown as AppInstanceStore;
    app = express();
    app.use(express.json());
    app.use("/api/apps", createAppConfigRoutes(store, instances));
    app.use(errorHandler);
  });

  beforeEach(async () => {
    await store.clearStore();
    updateAppInstance.mockReset().mockResolvedValue(undefined);
    jest.mocked(generatePublicArtifacts).mockClear();
  });

  afterAll(async () => {
    await blocker?.end();
    await store?.clearStore();
    await store?.closeConnection();
  });

  it("keeps the form version of both PUTs", async () => {
    const v1 = await createProgram();
    const edits = [makeForm("name", "age"), makeForm("name", "sex")].map((form) => nextVersion(v1, form));

    const responses = await saveTogether(
      ...edits.map((form) => () => upload("put", { version: "1.0.1", entityForms: [form] })),
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const { active, archived } = await storedVersions();
    expect(active).toHaveLength(1);
    expect([...active, ...archived].sort()).toEqual([v1, ...edits.map((form) => form.version)].sort());
  });

  it.each([
    ["syncScope", { areaIds: ["north"] }],
    ["programs", [{ id: 7, name: "Cash" }]],
    ["claim169", { enabled: true, trustedIssuers: [] }],
    ["inji", { enabled: true, trustedIssuers: [], credentialTemplates: [] }],
  ] as const)("keeps the form version of a PUT that overlaps a PATCH of %s", async (section, value) => {
    const v1 = await createProgram();
    const edited = nextVersion(v1, makeForm("name", "age"));

    // Both orders, because the later one used to win.
    const responses = await saveTogether(
      () => upload("put", { version: "1.0.1", entityForms: [edited] }),
      () => patch(section, value),
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const { config, active, archived } = await storedVersions();
    expect({ active, archived }).toEqual({ active: [edited.version], archived: [v1] });
    expect(config[section]).toEqual(value);
  });

  it.each([
    ["a new program", false],
    ["an existing program", true],
  ])("keeps the forms of both uploads of %s", async (_label, exists) => {
    const before = exists ? [await createProgram()] : [];
    const forms = [makeForm("name", "age"), makeForm("name", "sex")];

    const responses = await saveTogether(
      ...forms.map((form) => () => upload("post", { version: "1.0.1", entityForms: [form] })),
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const { config, active, archived } = await storedVersions();
    const hashes = [...config.entityForms!, ...(config.entityFormHistory ?? [])].map((form) => form.formHash);
    expect(hashes).toEqual(expect.arrayContaining(forms.map((form) => computeFormHash(form))));
    const assigned = responses.flatMap((response) => response.body.assignedFormVersions);
    expect([...active, ...archived].sort()).toEqual([...before, ...assigned.map((form) => form.version)].sort());
  });

  it.each(["put", "post"] as const)("stores what each %s sent when both files arrive in the same millisecond", async (method) => {
    const v1 = await createProgram();
    const edits = [makeForm("name", "age"), makeForm("name", "sex")].map((form) => nextVersion(v1, form));

    // Neither upload is read before both files are on disk.
    const readFile = fs.readFile;
    let bothArrived = () => {};
    const arrived = new Promise<void>((resolve) => (bothArrived = resolve));
    let waiting = 0;
    const now = jest.spyOn(Date, "now").mockReturnValue(Date.now());
    const read = jest.spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof readFile>) => {
      if (++waiting === edits.length) bothArrived();
      await arrived;
      return readFile(...args);
    }) as typeof readFile);
    let responses: request.Response[];
    try {
      responses = await Promise.all(
        edits.map((form) => upload(method, { version: "1.0.1", entityForms: [form] }).then((response) => response)),
      );
    } finally {
      read.mockRestore();
      now.mockRestore();
    }

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const { config } = await storedVersions();
    const stored = [...config.entityForms!, ...config.entityFormHistory!].map(({ version, formio }) => ({ version, formio }));
    expect(stored).toHaveLength(3);
    expect(stored).toEqual(expect.arrayContaining(edits.map(({ version, formio }) => ({ version, formio }))));
  });

  it.each(["put", "post"] as const)("reports a saved %s as saved when its file cannot be removed", async (method) => {
    const v1 = await createProgram();
    const edited = nextVersion(v1, makeForm("name", "age"));
    const paths: string[] = [];
    const unlink = jest.spyOn(fs, "unlink").mockImplementation(async (file) => {
      paths.push(String(file));
      throw new Error("busy");
    });

    const response = await upload(method, { version: "1.0.1", entityForms: [edited] });
    unlink.mockRestore();
    await Promise.all(paths.map((file) => fs.rm(file, { force: true })));

    expect(response.status).toBe(200);
    expect((await storedVersions()).active).toEqual([edited.version]);
  });

  it("changes nothing when the next form version would be too long to sync", async () => {
    const version = "x".repeat(125);
    expect((await upload("post", { entityForms: [{ ...makeForm("name"), version }] })).status).toBe(200);
    const before = await store.getConfig(ID);

    const refused = await upload("post", { name: "Renamed", entityForms: [makeForm("name", "age")] });

    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/longer than 128 characters/);
    expect(await store.getConfig(ID)).toEqual(before);
  });

  it("changes nothing and frees the program when a save is refused", async () => {
    const v1 = await createProgram();

    const refused = await upload("put", { entityForms: [{ ...makeForm("name", "age"), version: v1 }] });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("Form 'person' changed without bumping version");
    expect((await storedVersions()).active).toEqual([v1]);

    expect((await patch("inji", null)).status).toBe(200);
  });

  it("publishes the newest config last when the older save is slower", async () => {
    const v1 = await createProgram();
    const older = nextVersion(v1, makeForm("name", "age"));
    const newer = nextVersion(older.version!, makeForm("name", "sex"));
    let finishOlder = () => {};
    const olderStarted = new Promise<void>((started) => {
      updateAppInstance.mockImplementationOnce(() => {
        started();
        return new Promise<void>((resolve) => (finishOlder = resolve));
      });
    });

    const slow = upload("put", { version: "1.0.1", entityForms: [older] }).then((response) => response);
    await olderStarted;
    expect((await upload("put", { version: "1.0.2", entityForms: [newer] })).status).toBe(200);
    finishOlder();
    expect((await slow).status).toBe(200);

    const [, published] = jest.mocked(generatePublicArtifacts).mock.lastCall!;
    expect(published.entityForms![0].version).toBe(newer.version);
  });
});
