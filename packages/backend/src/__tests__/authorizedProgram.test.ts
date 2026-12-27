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
import request from "supertest";
import { v4 as uuidv4 } from "uuid";
import { FormSubmission, SyncLevel } from "@idpass/data-collect-core";
import { run } from "../syncServer";
import { AppConfig, SyncServerInstance } from "../types";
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
const postgresUrl = getConnectionString("authorized_program");

const program = (id: string): AppConfig =>
  ({
    id,
    artifactId: `${id}-artifact`,
    name: id,
    version: "1.0.0",
    entityForms: [{ id: "individual", name: "individual", title: "Individual" }],
  }) as AppConfig;

const event = (entityGuid = uuidv4()): FormSubmission => ({
  guid: uuidv4(),
  entityGuid,
  type: "create-individual",
  data: { name: "Person" },
  timestamp: new Date().toISOString(),
  userId: "admin",
  syncLevel: SyncLevel.LOCAL,
});

describeIfPostgres("Authorized program", () => {
  let app: SyncServerInstance;
  let token: string;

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
    const admin = await request(app.httpServer)
      .post("/api/users/login")
      .send({ email: "admin@authorized-program.test", password: "admin1@" });
    await request(app.httpServer)
      .post("/api/users")
      .set("Authorization", `Bearer ${admin.body.token}`)
      .send({ email: "member@authorized-program.test", password: "Password123!", role: "USER", tenantIds: [OWN] });
    const login = await request(app.httpServer)
      .post("/api/users/login")
      .send({ email: "member@authorized-program.test", password: "Password123!" });
    token = login.body.token;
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
    const adminUser = await app.userStore.getUser("admin@authorized-program.test");
    const adminToken = jwt.sign(
      { id: adminUser!.id, email: adminUser!.email, role: adminUser!.role, tenantIds: [] },
      process.env.JWT_SECRET as string,
    );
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

  it("authorizes an attachment upload against the program in the parsed form", async () => {
    const upload = await request(app.httpServer)
      .post("/api/attachments/upload?configId=" + OWN)
      .set("Authorization", `Bearer ${token}`)
      .field("entityGuid", uuidv4())
      .field("configId", OTHER)
      .attach("file", Buffer.from("record"), { filename: "record.txt", contentType: "text/plain" });
    expect(upload.status).toBe(400);

    const adminUser = await app.userStore.getUser("admin@authorized-program.test");
    const adminToken = jwt.sign(
      { id: adminUser!.id, email: adminUser!.email, role: adminUser!.role, tenantIds: [] },
      process.env.JWT_SECRET as string,
    );
    const listed = await request(app.httpServer)
      .get(`/api/attachments?configId=${OTHER}`)
      .set("Authorization", `Bearer ${adminToken}`);
    if (listed.status === 200) {
      expect(listed.body.attachments ?? listed.body).toEqual([]);
    }
  });

  it("authorizes potential-duplicate resolve against one program", async () => {
    const resolved = await asMember()
      .post("/api/potential-duplicates/resolve?configId=" + OWN)
      .send({ configId: OTHER, newItem: uuidv4(), existingItem: uuidv4(), shouldDeleteNewItem: true });
    expect(resolved.status).toBe(400);
  });

  it("reads current membership, including for review lists", async () => {
    const member = await app.userStore.getUser("member@authorized-program.test");
    expect(member).toBeTruthy();
    await app.userStore.updateUser({ ...member!, tenantIds: [], roleAssignments: [] });

    expect((await asMember().get(`/api/entities?configId=${OWN}`)).status).toBe(403);
    expect((await asMember().get(`/api/reviews?tenantId=${OWN}`)).status).toBe(403);

    await app.userStore.deleteUser(member!.email);
    expect((await asMember().get(`/api/entities?configId=${OWN}`)).status).toBe(401);
    expect((await asMember().get(`/api/reviews?tenantId=${OWN}`)).status).toBe(401);
  });

  it("refuses a refresh token used as an access token, including on /api/users", async () => {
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
});
