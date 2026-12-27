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
 * A request names one program, and handlers use only the value that was authorized.
 * Membership is read from the database on each request.
 */
import "dotenv/config";
import jwt from "jsonwebtoken";
import { Pool } from "pg";
import request from "supertest";
import { v4 as uuidv4 } from "uuid";
import { FormSubmission, SyncLevel } from "@idpass/data-collect-core";
import { run } from "../syncServer";
import { AppConfig, Role, SyncServerInstance } from "../types";
import { describeIfPostgres, ensureDatabaseExists, getConnectionString } from "./helpers/testDb";

jest.mock("../utils/logger", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pino = require("pino");
  const silentLogger = pino({ level: "silent" });
  return {
    createLogger: () => silentLogger.child({ component: "test" }),
    logger: silentLogger,
  };
});

const OWN = "own-program";
const OTHER = "other-program";
const MEMBER = "member@authorized-program.test";
const postgresUrl = getConnectionString("authorized_program");

const program = (id: string): AppConfig =>
  ({
    id,
    artifactId: `${id}-artifact`,
    name: id,
    version: "1.0.0",
    entityForms: [{ id: "individual", name: "individual", title: "Individual" }],
  }) as AppConfig;

const event = (entityGuid = uuidv4(), data: Record<string, unknown> = {}): FormSubmission => ({
  guid: uuidv4(),
  entityGuid,
  type: "create-individual",
  data: { name: "Person", ...data },
  timestamp: new Date().toISOString(),
  userId: "admin",
  syncLevel: SyncLevel.LOCAL,
});

describeIfPostgres("Authorized program", () => {
  let app: SyncServerInstance;
  let token: string;

  /** An access token as issued at sign-in, from the user as stored now. */
  const signToken = async (email: string) => {
    const user = await app.userStore.getUser(email);
    const { id, role, tenantIds, roleAssignments } = user!;
    return jwt.sign({ id, email, role, tenantIds, roleAssignments }, process.env.JWT_SECRET as string);
  };
  const signAdminToken = () => signToken("admin@authorized-program.test");

  beforeAll(async () => {
    process.env.JWT_SECRET ??= "authorized-program-test-secret";
    process.env.NODE_ENV = "test";
    await ensureDatabaseExists(postgresUrl);
  });

  beforeEach(async () => {
    app = await run({
      port: 0,
      adminPassword: "admin1@",
      adminEmail: "admin@authorized-program.test",
      postgresUrl,
    });
    for (const id of [OWN, OTHER, "default"]) {
      await app.appConfigStore.saveConfig(program(id));
      await app.appInstanceStore.createAppInstance(id);
    }
    // Signed here rather than through /login, which is rate limited.
    await app.userStore.saveUser({ email: MEMBER, passwordHash: "unused", role: Role.USER, tenantIds: [OWN] });
    token = await signToken(MEMBER);
  });

  afterEach(async () => {
    await app.clearStore();
    await app.closeConnection();
  });

  const asMember = () => {
    const auth = { Authorization: `Bearer ${token}` };
    const http = request(app.httpServer);
    return {
      get: (path: string) => http.get(path).set(auth),
      post: (path: string) => http.post(path).set(auth),
    };
  };

  /** Changes the stored user; the token issued at sign-in stays the same. */
  const updateMember = async (changes: Record<string, unknown>) => {
    const member = await app.userStore.getUser(MEMBER);
    await app.userStore.updateUser({ ...member!, ...changes });
  };

  const programEvents = async (id: string) => (await app.appInstanceStore.getAppInstance(id))!.edm.getAllEvents();

  it("authorizes one program and uses only that value for entity reads and search", async () => {
    const otherGuid = uuidv4();
    await (await app.appInstanceStore.getAppInstance(OTHER))!.edm.submitForm(event(otherGuid));

    const list = await asMember().get("/api/entities?configId=" + OWN);
    expect(list.status).toBe(200);
    expect(list.body).toEqual([]);

    const count = await asMember().get("/api/entities/count?configId=" + OWN);
    expect(count.body).toEqual({ count: 0 });

    const one = await asMember().get(`/api/entities/${otherGuid}?configId=${OWN}`);
    expect(one.status).toBe(404);

    const search = await asMember().post("/api/entities/search?configId=" + OWN).send({ configId: OTHER, criteria: [] });
    expect(search.status).toBe(400);
  });

  it("authorizes one program for sync push, audit logs, external sync, and the pull callback", async () => {
    const pushed = await asMember()
      .post("/api/sync/push?configId=" + OWN)
      .send({ configId: OTHER, events: [event()] });
    expect(pushed.status).toBe(400);
    expect(await (await app.appInstanceStore.getAppInstance(OTHER))!.edm.getAllEvents()).toEqual([]);

    const audit = await asMember()
      .post("/api/sync/push/audit-logs?configId=" + OWN)
      .send({
        configId: OTHER,
        auditLogs: [{
          guid: uuidv4(),
          entityGuid: uuidv4(),
          eventGuid: uuidv4(),
          action: "read",
          timestamp: new Date().toISOString(),
          userId: "member",
          changes: {},
          signature: "test",
        }],
      });
    expect(audit.status).toBe(400);

    const started = await asMember().post("/api/sync/external?configId=" + OWN).send({ configId: OTHER });
    expect(started.status).toBe(400);

    const callback = await asMember().get("/api/sync/pull/callback?configId=" + OWN);
    expect(callback.status).toBe(200);
    const ownOnly = await asMember().get("/api/sync/pull/callback?configId=" + OTHER);
    expect(ownOnly.status).toBe(403);
  });

  it("authorizes one program for conflict list, get, and resolve", async () => {
    const listed = await asMember().get("/api/conflicts?configId=" + OWN);
    expect(listed.status).toBe(200);
    expect(listed.body.conflicts).toEqual([]);

    const one = await asMember().get(`/api/conflicts/${uuidv4()}?configId=${OWN}`);
    expect(one.status).toBe(404);

    const resolved = await asMember()
      .post(`/api/conflicts/${uuidv4()}/resolve?configId=${OWN}`)
      .send({ configId: OTHER, resolution: "local" });
    expect(resolved.status).toBe(400);
  });

  it("authorizes a sync job retry and cancel against the program stored on the job", async () => {
    const adminToken = await signAdminToken();
    const started = await request(app.httpServer)
      .post("/api/sync/external")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ configId: OTHER });
    expect(started.status).toBe(202);

    const retry = await asMember().post(`/api/sync/external/${started.body.jobId}/retry?configId=${OWN}`);
    expect(retry.status).toBe(403);
    const cancel = await asMember().post(`/api/sync/external/${started.body.jobId}/cancel?configId=${OWN}`);
    expect(cancel.status).toBe(403);
  });

  it("answers 404 when cancelling a sync job that has no record", async () => {
    const cancel = await request(app.httpServer)
      .post(`/api/sync/external/${uuidv4()}/cancel?configId=${OWN}`)
      .set("Authorization", `Bearer ${await signAdminToken()}`);
    expect(cancel.status).toBe(404);
    expect(cancel.body.message).toBe("Sync job not found");
  });

  it("authorizes an attachment upload against the program in the parsed form", async () => {
    const entityGuid = uuidv4();
    const upload = await request(app.httpServer)
      .post("/api/attachments/upload?configId=" + OWN)
      .set("Authorization", `Bearer ${token}`)
      .field("entityGuid", entityGuid)
      .field("configId", OTHER)
      .attach("file", Buffer.from("record"), { filename: "record.txt", contentType: "text/plain" });
    expect(upload.status).toBe(400);

    const pool = new Pool({ connectionString: postgresUrl });
    try {
      const stored = await pool.query("SELECT guid FROM attachments WHERE entity_guid = $1", [entityGuid]);
      expect(stored.rows).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("authorizes potential-duplicate resolve against one program", async () => {
    const resolved = await asMember()
      .post("/api/potential-duplicates/resolve?configId=" + OWN)
      .send({ configId: OTHER, newItem: uuidv4(), existingItem: uuidv4(), shouldDeleteNewItem: true });
    expect(resolved.status).toBe(400);
  });

  it("reads current membership, including for review lists", async () => {
    const member = await app.userStore.getUser(MEMBER);
    expect(member).toBeTruthy();
    await app.userStore.updateUser({ ...member!, tenantIds: [], roleAssignments: [] });

    expect((await asMember().get(`/api/entities?configId=${OWN}`)).status).toBe(403);
    expect((await asMember().get(`/api/reviews?tenantId=${OWN}`)).status).toBe(403);

    await app.userStore.deleteUser(member!.email);
    expect((await asMember().get(`/api/entities?configId=${OWN}`)).status).toBe(401);
    expect((await asMember().get(`/api/reviews?tenantId=${OWN}`)).status).toBe(401);
  });

  it("accepts refresh tokens only for renewing a session", async () => {
    const refresh = jwt.sign(
      { id: 1, email: "admin@authorized-program.test", type: "refresh" },
      process.env.JWT_SECRET as string,
      { expiresIn: "30d" },
    );

    const users = await request(app.httpServer).get("/api/users").set("Authorization", `Bearer ${refresh}`);
    expect(users.status).toBe(401);
    const entities = await request(app.httpServer)
      .get(`/api/entities?configId=${OWN}`)
      .set("Authorization", `Bearer ${refresh}`);
    expect(entities.status).toBe(401);

    const renewed = await request(app.httpServer).post("/api/users/refresh").send({ refreshToken: refresh });
    expect(renewed.status).toBe(200);
    expect(renewed.body.token).toBeTruthy();
  });

  describe.each([
    ["a removed member", 403, () => updateMember({ tenantIds: [], roleAssignments: [] })],
    ["a deleted account", 401, () => app.userStore.deleteUser(MEMBER)],
  ])("current membership for %s", (_name, status, change) => {
    it("applies to pull", async () => {
      expect((await asMember().get(`/api/sync/pull?configId=${OWN}`)).status).toBe(200);
      await change();
      expect((await asMember().get(`/api/sync/pull?configId=${OWN}`)).status).toBe(status);
    });

    it("applies to push", async () => {
      await change();
      const pushed = await asMember().post("/api/sync/push").send({ configId: OWN, events: [event()] });
      expect(pushed.status).toBe(status);
      expect(await programEvents(OWN)).toEqual([]);
    });

    it("applies to the pull callback", async () => {
      await change();
      expect((await asMember().get(`/api/sync/pull/callback?configId=${OWN}`)).status).toBe(status);
    });

    it("applies to a program config", async () => {
      expect((await asMember().get(`/api/apps/${OWN}`)).status).toBe(200);
      await change();
      expect((await asMember().get(`/api/apps/${OWN}`)).status).toBe(status);
    });
  });

  it("lists programs from the current membership", async () => {
    const ids = async () => (await asMember().get("/api/apps")).body.data.map((entry: { id: string }) => entry.id);
    expect(await ids()).toEqual([OWN]);
    await updateMember({ tenantIds: [OTHER] });
    expect(await ids()).toEqual([OTHER]);
  });

  it("reads the current role when listing programs", async () => {
    const member = await app.userStore.getUser(MEMBER);
    token = jwt.sign(
      { id: member!.id, email: MEMBER, role: Role.ADMIN, tenantIds: [] },
      process.env.JWT_SECRET as string,
    );
    const listed = await asMember().get("/api/apps");
    expect(listed.body.data.map((entry: { id: string }) => entry.id)).toEqual([OWN]);
  });

  it.each([
    ["/api/users/check-token", "get"],
    ["/api/openspp-fields/parse", "post"],
  ] as const)("requires a current account on %s", async (path, method) => {
    expect((await asMember()[method](path)).status).not.toBe(401);
    await app.userStore.deleteUser(MEMBER);
    expect((await asMember()[method](path)).status).toBe(401);
  });

  describe("area limit on push", () => {
    const limitTo = (areaId: string) =>
      updateMember({ roleAssignments: [{ tenantId: OWN, role: "enumerator", areaId }] });
    const push = (query: string, body: Record<string, unknown>, areaId: string) =>
      asMember()
        .post(`/api/sync/push${query}`)
        .set("X-Device-Id", "device-1")
        .send({ ...body, events: [event(uuidv4(), { area_id: areaId })] });

    it.each([
      ["query", `?configId=${OWN}`, {}],
      ["body", "", { configId: OWN }],
      ["query and body", `?configId=${OWN}`, { configId: OWN }],
    ])("uses the authorized program when it is named in the %s", async (_name, query, body) => {
      await limitTo("north");
      // Same assignment in the token, so only the choice of program is under test.
      token = await signToken(MEMBER);

      const outside = await push(query, body, "south");
      expect(outside.status).toBe(422);
      expect(await programEvents(OWN)).toEqual([]);

      const inside = await push(query, body, "north");
      expect(inside.status).toBe(200);
      expect(await programEvents(OWN)).toHaveLength(1);
    });

    it("reads the current assignment", async () => {
      await limitTo("north");
      expect((await push("", { configId: OWN }, "south")).status).toBe(422);
      expect(await programEvents(OWN)).toEqual([]);
    });
  });

  it("checks every tenantId a review config request names", async () => {
    await updateMember({ roleAssignments: [{ tenantId: OWN, role: "supervisor" }] });
    token = await signToken(MEMBER);

    const own = await asMember().get(`/api/reviews/config/${OWN}?configId=${OWN}&tenantId=${OWN}`);
    expect(own.status).toBe(200);

    const query = await asMember().get(`/api/reviews/config/${OTHER}?configId=${OWN}&tenantId=${OWN}`);
    expect(query.status).toBe(403);
    const body = await asMember().get(`/api/reviews/config/${OTHER}?configId=${OWN}`).send({ tenantId: OWN });
    expect(body.status).toBe(403);
    const repeated = await asMember().get(`/api/reviews?configId=${OWN}&tenantId=${OWN}&tenantId=${OTHER}`);
    expect(repeated.status).toBe(403);
  });

  it("counts a role assignment only while the user is a member of its program", async () => {
    const adminToken = await signAdminToken();
    const configured = await request(app.httpServer)
      .put(`/api/reviews/config/${OTHER}/create-individual`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ policy: "internal-review", requiredRole: "supervisor" });
    expect(configured.status).toBe(200);
    const submitted = await request(app.httpServer)
      .post("/api/reviews/submit")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: OTHER, formData: event() });
    expect(submitted.status).toBe(200);

    await updateMember({
      tenantIds: [OWN],
      roleAssignments: [
        { tenantId: OWN, role: "supervisor" },
        { tenantId: OTHER, role: "supervisor" },
      ],
    });
    const approve = () => asMember().post(`/api/reviews/${submitted.body.review.id}/approve?configId=${OWN}`);
    expect((await approve()).status).toBe(403);
    expect(await programEvents(OTHER)).toEqual([]);

    await updateMember({ tenantIds: [OWN, OTHER] });
    expect((await approve()).status).toBe(200);
  });

  describe("sign-in through a program's own provider", () => {
    const asProviderUser = (path: string, method: "get" | "post" = "get") =>
      request(app.httpServer)[method](path).set("Authorization", "Provider provider-token");

    beforeEach(async () => {
      const own = await app.appInstanceStore.getAppInstance(OWN);
      jest.spyOn(own!.edm, "validateToken").mockResolvedValue(true);
    });

    it("keeps access to that program's conflicts", async () => {
      const listed = await asProviderUser(`/api/conflicts?configId=${OWN}`);
      expect(listed.status).toBe(200);
      expect((await asProviderUser(`/api/conflicts/${uuidv4()}?configId=${OWN}`)).status).toBe(404);
      const resolved = await asProviderUser(`/api/conflicts/${uuidv4()}/resolve?configId=${OWN}`, "post")
        .send({ resolution: "local" });
      expect(resolved.status).toBe(404);
    });

    it("keeps access to that program's sync and to no other program", async () => {
      expect((await asProviderUser(`/api/sync/pull?configId=${OWN}`)).status).toBe(200);
      const pushed = await asProviderUser("/api/sync/push", "post").send({ configId: OWN, events: [event()] });
      expect(pushed.status).toBe(200);
      expect((await asProviderUser(`/api/sync/pull?configId=${OTHER}`)).status).toBe(401);
      expect((await asProviderUser(`/api/conflicts?configId=${OTHER}`)).status).toBe(401);
    });
  });

  it("requires configId in the query on pull", async () => {
    await updateMember({ tenantIds: [OWN, "default"] });
    token = await signToken(MEMBER);
    const pulled = await asMember().get("/api/sync/pull");
    expect(pulled.status).toBe(400);
    expect(pulled.body.message).toBe("configId is required");
  });
});
