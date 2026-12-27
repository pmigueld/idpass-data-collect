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

import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { v4 as uuidv4 } from "uuid";
import {
  AuthStorageAdapter,
  EntityDataManager,
  EntityDoc,
  EntityPair,
  EntityStore,
  EntityStoreImpl,
  EventApplierService,
  EventStore,
  EventStoreImpl,
  FormSubmission,
  InternalSyncManager,
  PostgresEntityStorageAdapter,
  PostgresEventStorageAdapter,
  SyncLevel,
} from "@idpass/data-collect-core";
import { errorHandler } from "../middlewares/errorHandlers";
import { createEntitiesRouter } from "../routes/entitiesRoute";
import { createSyncRouter } from "../routes/syncRoute";
import { run } from "../syncServer";
import { AppConfig, AppInstanceStore, Role, SyncServerInstance } from "../types";
import { FORM_VERSION_MAX_LENGTH } from "../utils/entityFormVersions";
import { describeIfPostgres, ensureDatabaseExists, getConnectionString } from "./helpers/testDb";

const V1 = "1.0.0+aaaa1111";
const V2 = "1.0.1+bbbb2222";
const CONFIG_ID = "form-version-sync";

const at = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();

const makeEvent = (overrides: Partial<FormSubmission> & { entityGuid: string }): FormSubmission => ({
  guid: uuidv4(),
  type: "create-individual",
  data: {},
  timestamp: at(0),
  userId: "field-worker",
  syncLevel: SyncLevel.LOCAL,
  ...overrides,
});

function createMemoryStores() {
  const events: FormSubmission[] = [];
  const entities = new Map<string, EntityPair>();
  const cursorOf = (event: FormSubmission) => `${event.timestamp}|${event.guid}`;

  const eventStore = {
    saveEvent: async (event: FormSubmission) => {
      events.push(structuredClone(event));
      return event.guid;
    },
    isEventExisted: async (guid: string) => events.some((event) => event.guid === guid),
    getAllEvents: async () => structuredClone(events),
    getEventsSincePagination: async (cursor: string, limit: number) => {
      const newer = events
        .filter((event) => cursorOf(event) > cursor)
        .sort((a, b) => cursorOf(a).localeCompare(cursorOf(b)));
      const page = structuredClone(newer.slice(0, limit));
      return { events: page, nextCursor: newer.length > limit ? cursorOf(page[page.length - 1]) : null };
    },
    logAuditEntry: async () => undefined,
  } as unknown as EventStore;

  const entityStore = {
    getEntity: async (guid: string) => structuredClone(entities.get(guid) ?? null),
    getAllEntities: async () => structuredClone([...entities.values()]),
    searchEntities: async () => structuredClone([...entities.values()]),
    getPotentialDuplicates: async () => [],
    savePotentialDuplicates: async () => undefined,
    saveEntity: async (initial: EntityDoc | null, modified: EntityDoc) => {
      entities.set(modified.guid, structuredClone({ guid: modified.guid, initial, modified }));
    },
  } as unknown as EntityStore;

  return { eventStore, entityStore, applier: new EventApplierService(eventStore, entityStore) };
}

describe("Sync route: form versions", () => {
  let app: express.Express;
  let server: ReturnType<typeof createMemoryStores>;
  let device: ReturnType<typeof createMemoryStores>;
  let auth: string;

  const push = (...events: unknown[]) =>
    request(app).post("/api/sync/push").set("Authorization", auth).send({ configId: CONFIG_ID, events });

  /** Pulls like the client does, applies what arrives, and returns the next cursor. */
  const pullToDevice = async (cursor: string) => {
    const response = await request(app)
      .get("/api/sync/pull")
      .query({ configId: CONFIG_ID, since: cursor })
      .set("Authorization", auth);
    expect(response.status).toBe(200);
    const events = response.body.events as FormSubmission[];
    for (const event of events) {
      await device.applier.submitForm({ ...event, syncLevel: SyncLevel.REMOTE });
    }
    const last = events[events.length - 1];
    return { events, cursor: last ? `${last.timestamp}|${last.guid}` : cursor };
  };

  const getFromApi = async (path: string) => {
    const response = await request(app).get(path).query({ configId: CONFIG_ID }).set("Authorization", auth);
    expect(response.status).toBe(200);
    return response.body;
  };

  const versionOnDevice = async (guid: string) =>
    (await device.entityStore.getEntity(guid))?.modified.formVersion;

  beforeEach(() => {
    process.env.JWT_SECRET ||= "test-jwt-secret-for-unit-tests";
    auth = `Bearer ${jwt.sign({ id: 1, email: "admin@test.local", role: Role.ADMIN, tenantIds: [] }, process.env.JWT_SECRET)}`;
    server = createMemoryStores();
    device = createMemoryStores();
    const appInstanceStore = {
      getAppInstance: async () => ({
        configId: CONFIG_ID,
        config: { id: CONFIG_ID, name: "Form versions" },
        edm: new EntityDataManager(server.eventStore, server.entityStore, server.applier),
      }),
    } as unknown as AppInstanceStore;

    const userStore = {
      getUser: async (email: string) => ({
        id: 1,
        email,
        role: Role.ADMIN,
        passwordHash: "",
        tenantIds: [],
        roleAssignments: [],
      }),
    } as unknown as Parameters<typeof createSyncRouter>[1];

    app = express();
    app.use(express.json());
    app.use("/api/sync", createSyncRouter(appInstanceStore, userStore));
    app.use("/api/entities", createEntitiesRouter(appInstanceStore, userStore));
    app.use(errorHandler);
    // The entity data manager logs every entity it reads.
    jest.spyOn(console, "debug").mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  test("a form version survives push, pull and client apply across sync cycles", async () => {
    const entityGuid = uuidv4();

    const created = await push(
      makeEvent({ entityGuid, data: { name: "Alice", entityName: "individual" }, timestamp: at(-3), formVersion: V1 }),
    );
    expect(created.status).toBe(200);
    const first = await pullToDevice(at(-60));
    expect(first.events.map((event) => event.formVersion)).toEqual([V1]);
    expect(await versionOnDevice(entityGuid)).toBe(V1);

    // A later event without a version keeps the one the entity already has.
    await push(makeEvent({ entityGuid, type: "update-individual", data: { age: 32 }, timestamp: at(-2) }));
    const second = await pullToDevice(first.cursor);
    expect(second.events).toHaveLength(1);
    expect(second.cursor > first.cursor).toBe(true);
    expect(await versionOnDevice(entityGuid)).toBe(V1);
    expect((await getFromApi(`/api/entities/${entityGuid}`)).formVersion).toBe(V1);

    await push(
      makeEvent({ entityGuid, type: "update-individual", data: { age: 33 }, timestamp: at(-1), formVersion: V2 }),
    );
    const third = await pullToDevice(second.cursor);
    expect(third.events.map((event) => event.formVersion)).toEqual([V2]);
    expect(await versionOnDevice(entityGuid)).toBe(V2);
    expect(await getFromApi(`/api/entities/${entityGuid}`)).toMatchObject({
      formVersion: V2,
      data: { name: "Alice", age: 33 },
    });

    expect((await pullToDevice(third.cursor)).events).toEqual([]);
    expect(await device.entityStore.getAllEntities()).toHaveLength(1);
    expect(await server.entityStore.getAllEntities()).toHaveLength(1);
  });

  test("every entity response carries the form version", async () => {
    const groupGuid = uuidv4();
    const memberGuid = uuidv4();
    await push(
      makeEvent({ entityGuid: memberGuid, data: { name: "Bob" }, timestamp: at(-2), formVersion: V1 }),
      makeEvent({
        entityGuid: groupGuid,
        type: "create-group",
        data: { name: "Household" },
        timestamp: at(-2),
        formVersion: V2,
      }),
    );
    await push(
      makeEvent({
        entityGuid: groupGuid,
        type: "add-member",
        data: { members: [{ guid: memberGuid, name: "Bob" }] },
        timestamp: at(-1),
        formVersion: V2,
      }),
    );
    const expected = { [groupGuid]: V2, [memberGuid]: V1 };
    const versionsByGuid = (entities: Array<{ guid: string; formVersion?: string }>) =>
      Object.fromEntries(entities.map((entity) => [entity.guid, entity.formVersion]));

    expect(versionsByGuid(await getFromApi("/api/entities"))).toEqual(expected);
    expect(versionsByGuid(await getFromApi(`/api/entities/${groupGuid}/members`))).toEqual({ [memberGuid]: V1 });
    expect((await getFromApi(`/api/entities/${groupGuid}`)).formVersion).toBe(V2);

    const search = await request(app)
      .post("/api/entities/search")
      .set("Authorization", auth)
      .send({ configId: CONFIG_ID, criteria: [] });
    expect(versionsByGuid(search.body)).toEqual(expected);
  });

  test("a missing, null or empty form version means none", async () => {
    const guids = [uuidv4(), uuidv4(), uuidv4()];
    const response = await push(
      makeEvent({ entityGuid: guids[0], data: { name: "Missing" } }),
      { ...makeEvent({ entityGuid: guids[1], data: { name: "Null" } }), formVersion: null },
      { ...makeEvent({ entityGuid: guids[2], data: { name: "Empty" } }), formVersion: "" },
    );

    expect(response.body).toMatchObject({ status: "success", applied: 3 });
    for (const guid of guids) {
      expect((await server.entityStore.getEntity(guid))?.modified.formVersion).toBeUndefined();
    }
  });

  test("an overlong form version is rejected", async () => {
    const response = await push(
      makeEvent({ entityGuid: uuidv4(), data: { name: "Carol" }, formVersion: "1".repeat(FORM_VERSION_MAX_LENGTH + 1) }),
    );

    expect(response.status).toBe(400);
    expect(await server.eventStore.getAllEvents()).toEqual([]);
  });
});

const postgresUrl = getConnectionString("sync_form_version");

/** Device storage. The Postgres adapter leaves scope state to clients, so keep it here. */
class DeviceEventStorage extends PostgresEventStorageAdapter {
  private scopeHash: string | null = null;

  override async getLastScopeHash() {
    return this.scopeHash;
  }

  override async setLastScopeHash(hash: string) {
    this.scopeHash = hash;
  }

  override async setLastScope() {}
}

describeIfPostgres("Sync route: form versions between two devices", () => {
  let server: SyncServerInstance;
  let baseUrl: string;
  let auth: string;
  const devices: Array<{ clear: () => Promise<void> }> = [];

  /** A client with its own database and the sync manager that ships to devices. */
  const createDevice = async (name: string) => {
    const deviceUrl = getConnectionString(`sync_form_version_${name}`);
    await ensureDatabaseExists(deviceUrl);
    const eventStore = new EventStoreImpl(new DeviceEventStorage(deviceUrl));
    const entityStore = new EntityStoreImpl(new PostgresEntityStorageAdapter(deviceUrl));
    await eventStore.initialize();
    await entityStore.initialize();
    const applier = new EventApplierService(eventStore, entityStore);
    const authStorage = {
      getToken: async () => ({ provider: "Bearer", token: auth.replace("Bearer ", "") }),
    } as unknown as AuthStorageAdapter;
    devices.push({
      clear: async () => {
        await eventStore.clearStore();
        await entityStore.clearStore();
        await eventStore.closeConnection();
        await entityStore.closeConnection();
      },
    });
    return {
      eventStore,
      entityStore,
      submit: (event: FormSubmission) => applier.submitForm(event),
      sync: () => new InternalSyncManager(eventStore, entityStore, applier, baseUrl, authStorage, CONFIG_ID).sync(),
    };
  };

  beforeAll(async () => {
    process.env.JWT_SECRET ||= "test-secret";
    await ensureDatabaseExists(postgresUrl);
    server = await run({ port: 0, adminPassword: "admin1@", adminEmail: "admin@example.com", postgresUrl });
    const address = server.httpServer.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    const config = {
      id: CONFIG_ID,
      name: "Form versions",
      entityForms: [{ id: "individual", name: "individual", title: "Individual", formio: { components: [] } }],
    } as unknown as AppConfig;
    await server.appConfigStore.saveConfig(config);
    await server.appInstanceStore.createAppInstance(CONFIG_ID);

    const login = await request(server.httpServer)
      .post("/api/users/login")
      .send({ email: "admin@example.com", password: "admin1@" });
    auth = `Bearer ${login.body.token}`;
  });

  afterAll(async () => {
    for (const device of devices) await device.clear();
    await server.clearStore();
    await server.closeConnection();
  });

  test("both devices agree on the form version after a second sync", async () => {
    const author = await createDevice("author");
    const reader = await createDevice("reader");
    const entityGuid = uuidv4();
    const versionOnReader = async () => (await reader.entityStore.getEntity(entityGuid))?.modified.formVersion;

    await author.submit(
      makeEvent({ entityGuid, data: { name: "Alice", entityName: "individual" }, timestamp: at(0), formVersion: V1 }),
    );
    await author.sync();
    await reader.sync();
    expect(await versionOnReader()).toBe(V1);
    const firstCursor = await reader.eventStore.getLastRemoteSyncTimestamp();

    await author.submit(makeEvent({ entityGuid, type: "update-individual", data: { age: 32 }, timestamp: at(1) }));
    await author.submit(
      makeEvent({ entityGuid, type: "update-individual", data: { age: 33 }, timestamp: at(2), formVersion: V2 }),
    );
    await author.sync();
    await reader.sync();
    expect(await versionOnReader()).toBe(V2);
    expect((await reader.eventStore.getLastRemoteSyncTimestamp()) > firstCursor).toBe(true);
    expect((await reader.eventStore.getAllEvents()).map((event) => event.formVersion)).toEqual([V1, undefined, V2]);

    const response = await request(server.httpServer)
      .get(`/api/entities/${entityGuid}`)
      .query({ configId: CONFIG_ID })
      .set("Authorization", auth);
    expect(response.body).toMatchObject({ formVersion: V2, data: { name: "Alice", age: 33 } });
    expect(await reader.entityStore.getAllEntities()).toHaveLength(1);
  });
});
