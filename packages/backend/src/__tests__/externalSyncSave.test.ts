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

import http from "http";
import { AddressInfo } from "net";
import { SyncLevel } from "@idpass/data-collect-core";
import jwt from "jsonwebtoken";
import request from "supertest";
import { v4 as uuidv4 } from "uuid";
import { run } from "../syncServer";
import { SyncServerInstance } from "../types";
import { describeIfPostgres, ensureDatabaseExists, getConnectionString } from "./helpers/testDb";

const postgresUrl = getConnectionString("external_sync_save");
const PROGRAM = "saved-while-syncing";
const PEOPLE = ["Ana", "Ben", "Cho", "Dee"];

interface Person {
  uuid: string;
  given_name: string;
  updated_at: string;
}

/** A registry that keeps every person it is asked to create and holds back its answer to the second one. */
function createRegistry() {
  const people: Person[] = [];
  let answerSecond = () => {};
  const held = new Promise<void>((resolve) => (answerSecond = resolve));
  let reached = () => {};
  const creatingSecond = new Promise<void>((resolve) => (reached = resolve));

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      const send = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url === "/oauth/token") return send(200, { access_token: "token", expires_in: 3600 });
      if (req.method === "POST" && req.url === "/v1/persons") {
        const person = { ...JSON.parse(body), uuid: uuidv4(), updated_at: new Date().toISOString() };
        people.push(person);
        if (people.length === 2) {
          reached();
          await held;
        }
        return send(201, person);
      }
      const known = people.find(({ uuid }) => req.url === `/v1/persons/${uuid}`);
      if (known) return send(200, known);
      const items = req.url?.startsWith("/v1/persons") ? people : [];
      return send(200, { items, total: items.length, limit: 100, offset: 0, next_offset: null });
    });
  });
  return { server, people, creatingSecond, answerSecond: () => answerSecond() };
}

describeIfPostgres("Saving a program while its external sync runs", () => {
  let app: SyncServerInstance;
  let registry: ReturnType<typeof createRegistry>;
  let token: string;

  const save = (method: "post" | "put") => {
    const config = {
      id: PROGRAM,
      name: PROGRAM,
      version: "1",
      entityForms: [],
      externalSync: {
        type: "mock",
        url: `http://127.0.0.1:${(registry.server.address() as AddressInfo).port}`,
        extraFields: [],
        adapterConfig: { clientId: "client", clientSecret: "secret" },
      },
    };
    const agent = request(app.httpServer);
    return (method === "post" ? agent.post("/api/apps") : agent.put(`/api/apps/${PROGRAM}`))
      .set("Authorization", `Bearer ${token}`)
      .attach("config", Buffer.from(JSON.stringify(config)), {
        filename: `${uuidv4()}.json`,
        contentType: "application/json",
      })
      .expect(200);
  };

  const get = async (path: string) =>
    (await request(app.httpServer).get(path).set("Authorization", `Bearer ${token}`).expect(200)).body;

  const startJob = async (): Promise<string> => {
    const response = await request(app.httpServer)
      .post("/api/sync/external")
      .set("Authorization", `Bearer ${token}`)
      .send({ configId: PROGRAM })
      .expect(202);
    return response.body.jobId;
  };

  const finishedJob = async (jobId: string) => {
    for (;;) {
      const job = await get(`/api/sync/external/${jobId}`);
      if (["success", "partial", "failed"].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  beforeAll(async () => {
    process.env.JWT_SECRET ??= "test-secret";
    await ensureDatabaseExists(postgresUrl);
  });

  beforeEach(async () => {
    registry = createRegistry();
    await new Promise<void>((resolve) => registry.server.listen(0, "127.0.0.1", resolve));
    app = await run({
      port: 0,
      adminPassword: "admin1@",
      adminEmail: "admin@external-sync.test",
      postgresUrl: postgresUrl as string,
    });
    const admin = await app.userStore.getUser("admin@external-sync.test");
    token = jwt.sign(
      { id: admin?.id, email: admin?.email, role: admin?.role, tenantIds: [], roleAssignments: [] },
      process.env.JWT_SECRET as string,
      { expiresIn: "1h" },
    );
  });

  afterEach(async () => {
    registry.answerSecond();
    await app.clearStore();
    await app.closeConnection();
    registry.server.closeAllConnections();
    await new Promise((resolve) => registry.server.close(resolve));
  });

  it.each(["post", "put"] as const)("keeps one external record per person after a %s", async (method) => {
    await save("post");
    const instance = (await app.appInstanceStore.getAppInstance(PROGRAM))!;
    for (const name of PEOPLE) {
      await instance.edm.submitForm({
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-individual",
        data: { name, firstName: name },
        timestamp: new Date().toISOString(),
        userId: "test-user",
        syncLevel: SyncLevel.LOCAL,
      });
    }

    const first = await startJob();
    await registry.creatingSecond;
    await save(method);

    expect(await app.appInstanceStore.getAppInstance(PROGRAM)).not.toBe(instance);
    const status = await get(`/api/sync/status?configId=${PROGRAM}`);
    registry.answerSecond();
    const firstResult = await finishedJob(first);
    const secondResult = await finishedJob(await startJob());

    expect(registry.people.map((person) => person.given_name).sort()).toEqual(PEOPLE);
    const saved = await (await app.appInstanceStore.getAppInstance(PROGRAM))!.edm.getAllEntities();
    expect(saved).toHaveLength(PEOPLE.length);
    expect(status.isSyncing).toBe(true);
    expect(firstResult).toMatchObject({ status: "success", pushed: PEOPLE.length });
    expect(secondResult.status).toBe("success");
  });
});
