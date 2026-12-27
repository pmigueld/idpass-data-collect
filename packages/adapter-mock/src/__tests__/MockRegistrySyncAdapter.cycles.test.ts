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
import {
  adapterRegistry,
  EntityStoreImpl,
  EntityType,
  EventApplierService,
  EventStoreImpl,
  ExternalSyncManager,
  ProjectionRebuildService,
  SyncLevel,
  type EntityDoc,
  type FormSubmission,
  type GroupDoc,
  type RecordDoc,
} from "@idpass/data-collect-core";
import { v4 as uuidv4 } from "uuid";
import { AuthError, ConflictError, MockRegistryClient, RetryableError } from "../MockRegistryClient.js";
import { MockRegistrySyncAdapter } from "../MockRegistrySyncAdapter.js";
import type { IdentityDocument } from "../types.js";
import { FakeRegistry, SCHEME } from "./helpers/fakeRegistry.js";
import { InMemoryEntityStorageAdapter, InMemoryEventStorageAdapter } from "./helpers/inMemoryStores.js";

const CONFIG = {
  url: "http://mock-registry:9999",
  clientId: "mock-client",
  clientSecret: "mock-secret",
};

/** Before and after the wall clock, which core compares registry times with. */
const PAST = "2025-01-01T10:00:00.000Z";
const FUTURE = "2100-01-01T10:00:00.000Z";

function createStores() {
  const eventStore = new EventStoreImpl(new InMemoryEventStorageAdapter());
  const entityStore = new EntityStoreImpl(new InMemoryEntityStorageAdapter());
  return { eventStore, entityStore, events: new EventApplierService(eventStore, entityStore) };
}

describe("MockRegistrySyncAdapter over several sync cycles", () => {
  let registry: FakeRegistry;
  let stores: ReturnType<typeof createStores>;
  let adapter: MockRegistrySyncAdapter;
  let manager: ExternalSyncManager;

  beforeEach(async () => {
    registry = new FakeRegistry(PAST).install();
    stores = createStores();
    adapter = new MockRegistrySyncAdapter(stores.eventStore, stores.events);
    await adapter.initialize(CONFIG);

    adapterRegistry.register("mock", (deps) => new MockRegistrySyncAdapter(deps!.eventStore, deps!.eventApplierService));
    manager = new ExternalSyncManager(stores.eventStore, stores.events, {
      type: "mock",
      url: CONFIG.url,
      adapterConfig: { clientId: CONFIG.clientId, clientSecret: CONFIG.clientSecret },
    } as never);
    await manager.initialize();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Submit a form. Device edits reach the server's store with REMOTE level. */
  async function submit(
    type: string,
    entityGuid: string,
    data: Record<string, unknown>,
    syncLevel = SyncLevel.REMOTE,
  ): Promise<EntityDoc | null> {
    // Keeps modification times of consecutive edits apart.
    await new Promise((resolve) => setTimeout(resolve, 3));
    return stores.events.submitForm({
      guid: uuidv4(),
      entityGuid,
      type,
      data,
      timestamp: new Date().toISOString(),
      userId: "device",
      syncLevel,
    });
  }

  async function local<T extends EntityDoc = EntityDoc>(externalId: string): Promise<T> {
    const pair = await stores.entityStore.getEntityByExternalId(externalId);
    if (!pair) throw new Error(`no local entity for ${externalId}`);
    return pair.modified as T;
  }

  async function byGuid<T extends EntityDoc = EntityDoc>(guid: string): Promise<T> {
    return (await stores.entityStore.getEntity(guid))!.modified as T;
  }

  /** Replay the server's events on a fresh client in the order and pages the pull API sends them. */
  async function replayOnClient(pageSize: number) {
    const client = createStores();
    const events = (await stores.eventStore.getAllEvents()).sort((a, b) =>
      a.timestamp + a.guid < b.timestamp + b.guid ? -1 : 1,
    );
    for (let start = 0; start < events.length; start += pageSize) {
      for (const event of events.slice(start, start + pageSize)) {
        await client.events.submitForm({ ...event, syncLevel: SyncLevel.REMOTE }, { replay: true });
      }
    }
    return client.entityStore;
  }

  function passport(number: string, fields: Partial<IdentityDocument> = {}): IdentityDocument {
    return {
      document_type: "passport",
      issuing_authority: "Passport Office",
      ...fields,
      identifier: { identifier_type: "passport_number", identifier_value: number, identifier_scheme_id: SCHEME },
    };
  }

  describe("replaying pulled groups on a client", () => {
    it.each([1, 2, 3, 100])("keeps members when pages hold %i event(s)", async (pageSize) => {
      const ada = registry.addPerson();
      const byron = registry.addPerson({ given_name: "Byron" });
      const group = registry.addGroup({ memberships: [registry.member(ada.uuid), registry.member(byron.uuid)] });
      // The group's event now sorts before the event that creates this member.
      registry.edit(ada, { preferred_name: "Countess" });
      expect((await adapter.pull()).failed).toBe(0);

      const { guid } = await local(group.uuid);
      const memberGuids = [(await local(ada.uuid)).guid, (await local(byron.uuid)).guid];

      let client = await replayOnClient(pageSize);
      let replayed = (await client.getEntity(guid))!.modified as GroupDoc;
      expect([...replayed.memberIds].sort()).toEqual([...memberGuids].sort());

      registry.edit(group, { memberships: [registry.member(byron.uuid)] });
      expect((await adapter.pull()).pulled).toBe(1);

      client = await replayOnClient(pageSize);
      replayed = (await client.getEntity(guid))!.modified as GroupDoc;
      expect(replayed.memberIds).toEqual([memberGuids[1]]);
      expect(await client.getAllEntities()).toHaveLength(3);
    });

    it("sends no separate membership events", async () => {
      const ada = registry.addPerson();
      registry.addGroup({ memberships: [registry.member(ada.uuid)] });
      await adapter.pull();
      const types = (await stores.eventStore.getAllEvents()).map((event: FormSubmission) => event.type);
      expect(types.sort()).toEqual(["create-group", "create-individual"]);
    });

    it("keeps registry updates to a person whom a device added to a group", async () => {
      const [guid, groupGuid] = [uuidv4(), uuidv4()];
      await submit("create-individual", guid, { given_name: "Medora" });
      await submit("create-group", groupGuid, { name: "Leigh", members: [{ guid, type: EntityType.Individual }] });
      await manager.synchronize();
      const [person] = registry.persons.values();
      registry.setTime(new Date(Date.now() - 1000).toISOString());
      registry.edit(person, { contact_phone: "+44 1" });
      await manager.synchronize();
      expect((await byGuid(guid)).data.contact_phone).toBe("+44 1");

      const replayed = (await (await replayOnClient(2)).getEntity(guid))!.modified;
      expect(replayed.data.contact_phone).toBe("+44 1");
    });

    it("does not let a device's group membership hide an earlier registry change", async () => {
      const ada = registry.addPerson();
      await manager.synchronize();
      const { guid } = await local(ada.uuid);
      registry.edit(ada, { contact_phone: "+44 1" });
      await submit("create-group", uuidv4(), { name: "Household", members: [{ guid, type: EntityType.Individual }] });

      await manager.synchronize();
      expect((await byGuid(guid)).data.contact_phone).toBe("+44 1");
      expect(ada.contact_phone).toBe("+44 1");
    });

    it("pulls a member that the persons feed has not delivered", async () => {
      const ada = registry.addPerson();
      const group = registry.addGroup({ memberships: [registry.member(ada.uuid)] });
      const list = jest.spyOn(MockRegistryClient.prototype, "listPersons");
      list.mockResolvedValueOnce({ items: [], total: 0, limit: 100, offset: 0, next_offset: null });

      await adapter.pull();
      await adapter.pull();
      expect((await local<GroupDoc>(group.uuid)).memberIds).toEqual([(await local(ada.uuid)).guid]);
      expect(await stores.entityStore.getAllEntities()).toHaveLength(2);
    });
  });

  describe("conflicting group changes", () => {
    async function pulledGroup() {
      const ada = registry.addPerson();
      const group = registry.addGroup({ memberships: [registry.member(ada.uuid)] });
      await manager.synchronize();
      return { ada, group, guid: (await local(group.uuid)).guid, adaGuid: (await local(ada.uuid)).guid };
    }

    it("takes name and members from a newer registry change, and pushes nothing back", async () => {
      const { group, guid } = await pulledGroup();
      await submit("update-group", guid, { name: "Device name" });
      registry.setTime(FUTURE);
      registry.edit(group, { name: "Registry name", memberships: [] });

      const result = await manager.synchronize();
      expect(result.failed).toBe(0);
      expect(await byGuid<GroupDoc>(guid)).toMatchObject({ name: "Registry name", memberIds: [] });
      expect(registry.writes).toEqual([]);
      await manager.synchronize();
      expect(registry.writes).toEqual([]);
    });

    it("lets a newer registry removal win over a member added on a device", async () => {
      const { group, guid, adaGuid } = await pulledGroup();
      const newcomer = uuidv4();
      await submit("create-individual", newcomer, { given_name: "Medora" });
      await submit("add-member", guid, { members: [{ guid: newcomer, type: EntityType.Individual }] });
      registry.setTime(FUTURE);
      registry.edit(group, { memberships: [] });

      await manager.synchronize();
      expect((await byGuid<GroupDoc>(guid)).memberIds).not.toContain(adaGuid);
      expect(registry.writes.filter((write) => write.startsWith("member:"))).toEqual([]);
    });

    it("keeps name and members of a newer device change, and pushes both", async () => {
      const { ada, group, guid, adaGuid } = await pulledGroup();
      await submit("update-group", guid, { name: "Device name" });
      registry.edit(group, { name: "Older registry name", memberships: [] });

      expect((await manager.synchronize()).failed).toBe(0);
      expect(await byGuid<GroupDoc>(guid)).toMatchObject({ name: "Device name", memberIds: [adaGuid] });
      expect(group.name).toBe("Device name");
      expect(group.memberships?.map((m) => m.person_uuid)).toEqual([ada.uuid]);

      registry.writes.length = 0;
      await manager.synchronize();
      expect(registry.writes).toEqual([]);
      expect(await byGuid<GroupDoc>(guid)).toMatchObject({ name: "Device name", memberIds: [adaGuid] });
    });
  });

  describe("pull cursors through synchronize()", () => {
    it.each(["2025-01-01T10:00:00.000Z", "2099-06-01T10:00:00.000Z"])(
      "keeps registry time %s, also after an empty delta",
      async (time) => {
        registry.addPerson({ updated_at: time });
        await manager.synchronize();
        expect(await stores.eventStore.getLastPullExternalSyncTimestamp()).toBe(time);

        const list = jest.spyOn(MockRegistryClient.prototype, "listPersons");
        list.mockClear();
        expect((await manager.synchronize()).pulled).toBe(0);
        expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ updatedSince: time }));
        expect(await stores.eventStore.getLastPullExternalSyncTimestamp()).toBe(time);
      },
    );

    it("finds a person saved after the persons feed was read, behind a later enrollment", async () => {
      const ada = registry.addPerson();
      const readGroups = jest.spyOn(MockRegistryClient.prototype, "listGroups").getMockImplementation()!;
      jest.spyOn(MockRegistryClient.prototype, "listGroups").mockImplementationOnce(async (query) => {
        registry.edit(ada, { preferred_name: "Countess" });
        registry.addEnrollment({ beneficiary_uuid: ada.uuid, beneficiary_type: "person" });
        return readGroups(query);
      });

      await manager.synchronize();
      await manager.synchronize();
      expect((await local(ada.uuid)).data.preferred_name).toBe("Countess");
    });

    it("reads everything once when the store only has a wall-clock time from an earlier version", async () => {
      const ada = registry.addPerson();
      await stores.eventStore.setLastPullExternalSyncTimestamp(new Date().toISOString());
      await manager.synchronize();
      expect((await local(ada.uuid)).data.given_name).toBe("Ada");
      expect(await stores.eventStore.getLastPullExternalSyncTimestamp()).toBe(ada.updated_at);
    });

    it("reads times without a zone as UTC", async () => {
      registry.addPerson({ updated_at: "2025-01-01T10:00:00.123456" });
      await manager.synchronize();
      expect(await stores.eventStore.getLastPullExternalSyncTimestamp()).toBe("2025-01-01T10:00:00.123456Z");
      expect((await stores.eventStore.getAllEvents())[0].timestamp).toBe("2025-01-01T10:00:00.123456Z");
    });

    it("stays before a record that failed, and does not apply the later ones twice", async () => {
      const [first, second, third] = [registry.addPerson(), registry.addPerson(), registry.addPerson()];
      const submitForm = stores.events.submitForm.bind(stores.events);
      let broken = true;
      jest.spyOn(stores.events, "submitForm").mockImplementation(async (form, ...rest) => {
        if (broken && form.data.externalId === second.uuid) throw new Error("storage is down");
        return submitForm(form, ...rest);
      });

      expect(await adapter.pull()).toMatchObject({ success: false, pulled: 2, failed: 1 });
      const { version } = await local(third.uuid);
      broken = false;
      expect(await adapter.pull()).toMatchObject({ success: true, pulled: 1, failed: 0 });
      expect((await local(second.uuid)).data.externalId).toBe(second.uuid);
      expect((await local(first.uuid)).data.externalId).toBe(first.uuid);
      expect((await local(third.uuid)).version).toBe(version);
    });

    it("does not lose records that share a time when the feed breaks off between them", async () => {
      for (let i = 0; i < 150; i++) {
        registry.addPerson({ uuid: `same-${String(i).padStart(3, "0")}`, updated_at: PAST });
      }
      const list = jest.spyOn(MockRegistryClient.prototype, "listPersons");
      const read = list.getMockImplementation()!;
      list.mockImplementationOnce(read).mockRejectedValueOnce(new RetryableError("connection reset"));

      expect((await adapter.pull()).success).toBe(false);
      expect((await adapter.pull()).success).toBe(true);
      expect(await stores.entityStore.getAllEntities()).toHaveLength(150);
    });

    it("does not step over a record when an earlier one changes between two pages", async () => {
      const persons = Array.from({ length: 150 }, () => registry.addPerson());
      const list = jest.spyOn(MockRegistryClient.prototype, "listPersons");
      const read = list.getMockImplementation()!;
      list.mockImplementationOnce(async (query) => {
        const page = await read(query);
        registry.edit(persons[0], { preferred_name: "Moved" });
        return page;
      });

      expect((await adapter.pull()).success).toBe(true);
      expect(await stores.entityStore.getAllEntities()).toHaveLength(150);
      expect((await local(persons[0].uuid)).data.preferred_name).toBe("Moved");
    });
  });

  describe("records that hang off a pushed parent", () => {
    it("sends an identity document once", async () => {
      const guid = uuidv4();
      await submit("create-individual", guid, { given_name: "Ada", identity_documents: [passport("PP-1")] });
      await manager.synchronize();
      await submit("update-individual", guid, { preferred_name: "Countess" });
      await manager.synchronize();
      await submit("update-individual", guid, { preferred_name: "Ada K." });
      await manager.synchronize();

      const [person] = registry.persons.values();
      expect(person).toMatchObject({ preferred_name: "Ada K." });
      expect(person.identity_documents).toHaveLength(1);
      expect(registry.writes.filter((write) => write.startsWith("document:"))).toHaveLength(1);
    });

    it("retries only the documents that did not arrive", async () => {
      const guid = uuidv4();
      const documents = [passport("PP-1"), passport("PP-2")];
      await submit("create-individual", guid, { given_name: "Ada", identity_documents: documents });
      const add = jest.spyOn(MockRegistryClient.prototype, "addIdentityDocument");
      const send = add.getMockImplementation()!;
      add.mockImplementationOnce(send).mockRejectedValueOnce(new RetryableError("bad gateway"));

      expect(await manager.synchronize()).toMatchObject({ success: false, failed: 1 });
      const [person] = registry.persons.values();
      expect((await byGuid(guid)).externalId).toBe(person.uuid);

      // The pull of the second cycle sees the half-finished record first.
      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 1 });
      expect(registry.persons.size).toBe(1);
      expect(person.identity_documents?.map((d) => d.identifier?.identifier_value)).toEqual(["PP-1", "PP-2"]);
      expect((await byGuid(guid)).data.identity_documents).toHaveLength(2);

      registry.writes.length = 0;
      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 0 });
      expect(registry.writes).toEqual([]);
    });

    it("accepts a 409 for a document the registry already holds", async () => {
      const guid = uuidv4();
      await submit("create-individual", guid, { given_name: "Ada", identity_documents: [passport("PP-1")] });
      const add = jest.spyOn(MockRegistryClient.prototype, "addIdentityDocument");
      const send = add.getMockImplementation()!;
      add.mockImplementationOnce(async (uuid, document) => {
        await send(uuid, document);
        throw new ConflictError("exists", 409);
      });
      expect(await adapter.push([])).toMatchObject({ success: true, pushed: 1 });
    });

    it("reports a 409 for a document that belongs to someone else", async () => {
      registry.addPerson({ identifiers: [passport("PP-1").identifier!] });
      const guid = uuidv4();
      await submit("create-individual", guid, { given_name: "Eve", identity_documents: [passport("PP-1")] });

      for (let cycle = 0; cycle < 2; cycle++) {
        const result = await adapter.push([]);
        expect(result).toMatchObject({ success: false, failed: 1, pushed: 0 });
        expect(result.errors[0]).toMatchObject({ entityGuid: guid, retryable: false });
      }
      expect(registry.persons.size).toBe(2);
    });

    it("reports a document that lacks its identifier and still syncs the person", async () => {
      const guid = uuidv4();
      const documents = [{ document_type: "passport", issuing_authority: "Passport Office" }];
      await submit("create-individual", guid, { given_name: "Ada", identity_documents: documents });
      const result = await adapter.push([]);
      expect(result).toMatchObject({ success: true, pushed: 1 });
      expect(result.errors).toEqual([expect.objectContaining({ code: "PUSH_DOCUMENT_INCOMPLETE", entityGuid: guid })]);
    });

    it("links a record whose create response got lost and finishes its children", async () => {
      const guid = uuidv4();
      await submit("create-individual", guid, { given_name: "Ada", identity_documents: [passport("PP-1")] });
      const create = jest.spyOn(MockRegistryClient.prototype, "createPerson");
      const send = create.getMockImplementation()!;
      create.mockImplementationOnce(async (data) => {
        await send(data);
        throw new RetryableError("timeout");
      });

      expect((await manager.synchronize()).success).toBe(false);
      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 1 });
      const [person] = registry.persons.values();
      expect(registry.persons.size).toBe(1);
      expect(person.identity_documents).toHaveLength(1);
      expect(await stores.entityStore.getAllEntities()).toHaveLength(1);
      expect((await byGuid(guid)).externalId).toBe(person.uuid);
    });

    it("keeps a group waiting until its members are in the registry", async () => {
      const [groupGuid, memberGuid] = [uuidv4(), uuidv4()];
      await submit("create-individual", memberGuid, { given_name: "Ada" });
      await submit("create-group", groupGuid, {
        name: "Household",
        members: [{ guid: memberGuid, type: EntityType.Individual }],
      });
      jest.spyOn(MockRegistryClient.prototype, "createPerson").mockRejectedValueOnce(new RetryableError("bad gateway"));

      expect(await manager.synchronize()).toMatchObject({ failed: 1, skipped: 1 });
      expect(await manager.synchronize()).toMatchObject({ success: true, failed: 0 });
      const [person] = registry.persons.values();
      const [group] = registry.groups.values();
      expect(registry.groups.size).toBe(1);
      expect(group.memberships?.map((m) => m.person_uuid)).toEqual([person.uuid]);
      expect((await byGuid<GroupDoc>(groupGuid)).memberIds).toEqual([memberGuid]);
    });
  });

  describe("acknowledging pushed versions", () => {
    it("sends an edit that was saved while the previous one was in flight", async () => {
      const person = registry.addPerson();
      await manager.synchronize();
      const { guid } = await local(person.uuid);
      await submit("update-individual", guid, { preferred_name: "A" });

      const update = jest.spyOn(MockRegistryClient.prototype, "updatePerson");
      const send = update.getMockImplementation()!;
      update.mockImplementationOnce(async (...args) => {
        await submit("update-individual", guid, { preferred_name: "B" });
        return send(...args);
      });

      expect((await manager.synchronize()).pushed).toBe(1);
      expect(person.preferred_name).toBe("A");
      expect((await byGuid(guid)).data.preferred_name).toBe("B");

      expect((await manager.synchronize()).pushed).toBe(1);
      expect(person.preferred_name).toBe("B");
      expect((await manager.synchronize()).pushed).toBe(0);
    });

    it.each([SyncLevel.LOCAL, SyncLevel.REMOTE])("sends an edit of a linked group saved at sync level %i", async (level) => {
      const group = registry.addGroup();
      await manager.synchronize();
      const { guid } = await local(group.uuid);
      await submit("update-group", guid, { name: "Edited" }, level);

      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 1 });
      expect(group.name).toBe("Edited");
      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 0 });
      expect(registry.writes).toEqual([`patch:${group.uuid}`]);
    });

    it("tries again after the registry record changed during the push", async () => {
      const person = registry.addPerson();
      await manager.synchronize();
      const { guid } = await local(person.uuid);
      await submit("update-individual", guid, { preferred_name: "Device" });
      const update = jest.spyOn(MockRegistryClient.prototype, "updatePerson");
      const send = update.getMockImplementation()!;
      update.mockImplementationOnce(async (...args) => {
        registry.edit(person, { contact_phone: "+44 1" });
        return send(...args);
      });

      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 0, skipped: 1 });
      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 1 });
      expect(person.preferred_name).toBe("Device");
    });
  });

  describe("cleared values", () => {
    it("applies nulls and empty lists, and leaves absent fields alone", async () => {
      const person = registry.addPerson({
        preferred_name: "Countess",
        contact_phone: "+44 1",
        identity_documents: [passport("PP-1")],
      });
      const enrollment = registry.addEnrollment({
        beneficiary_uuid: person.uuid,
        beneficiary_type: "person",
        exit_date: "2025-02-01",
        exit_reason: "moved",
      });
      const group = registry.addGroup({ memberships: [registry.member(person.uuid)], formation_date: "2020-01-01" });
      await manager.synchronize();

      registry.edit(person, { preferred_name: null, identity_documents: [], contact_phone: undefined });
      registry.edit(enrollment, { exit_date: null, exit_reason: null });
      registry.edit(group, { memberships: [], formation_date: null });
      await manager.synchronize();

      const { data } = await local(person.uuid);
      expect(data).toMatchObject({ preferred_name: null, identity_documents: [], contact_phone: "+44 1" });
      expect((await local(enrollment.uuid)).data).toMatchObject({ exit_date: null, exit_reason: null });
      const pulledGroup = await local<GroupDoc>(group.uuid);
      expect(pulledGroup.memberIds).toEqual([]);
      expect(pulledGroup.data).toMatchObject({ memberships: [], formation_date: null });
    });
  });

  describe("enrollments created on a device", () => {
    async function enroll(data: Record<string, unknown>): Promise<string> {
      const guid = uuidv4();
      await submit("create-record", guid, { entityName: "enrollment", enrollment_status: "active", ...data });
      return guid;
    }

    it.each(["person", "group"] as const)("takes a %s beneficiary from data.parentGuid", async (kind) => {
      const parent = kind === "person" ? registry.addPerson() : registry.addGroup();
      await manager.synchronize();
      const { guid: parentGuid } = await local(parent.uuid);
      const guid = await enroll({ parentGuid });

      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 1 });
      const [enrollment] = registry.enrollments.values();
      expect(enrollment).toMatchObject({ beneficiary_uuid: parent.uuid, beneficiary_type: kind });

      await manager.synchronize();
      expect(await byGuid<RecordDoc>(guid)).toMatchObject({ externalId: enrollment.uuid, parentEntityGuid: parentGuid });
      expect(registry.enrollments.size).toBe(1);
    });

    it("waits for a beneficiary that is not in the registry yet", async () => {
      const parentGuid = uuidv4();
      await submit("create-individual", parentGuid, { given_name: "Ada" });
      await enroll({ parentGuid });
      jest.spyOn(MockRegistryClient.prototype, "createPerson").mockRejectedValueOnce(new RetryableError("bad gateway"));

      const first = await manager.synchronize();
      expect(first).toMatchObject({ failed: 1, skipped: 1 });
      expect(first.errors).toContainEqual(expect.objectContaining({ code: "PUSH_WAITING_FOR_BENEFICIARY", retryable: true }));
      expect(registry.enrollments.size).toBe(0);

      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 2 });
      expect(registry.enrollments.size).toBe(1);
    });

    it("does not push past an enrollment whose parent has not arrived", async () => {
      const parentGuid = uuidv4();
      await enroll({ parentGuid });
      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 0, skipped: 1 });
      expect(await stores.eventStore.getLastPushExternalSyncTimestamp()).toBe("");

      await submit("create-individual", parentGuid, { given_name: "Ada" });
      expect(await manager.synchronize()).toMatchObject({ success: true, pushed: 2 });
    });

    it("uses the parent even when the device names another beneficiary", async () => {
      const ada = registry.addPerson();
      await manager.synchronize();
      const { guid: parentGuid } = await local(ada.uuid);
      await enroll({ parentGuid, beneficiary_uuid: "somebody-else", beneficiary_type: "group" });
      await enroll({ beneficiary_uuid: "somebody-else", beneficiary_type: "person" });

      expect(await manager.synchronize()).toMatchObject({ pushed: 1, skipped: 1 });
      expect([...registry.enrollments.values()]).toEqual([
        expect.objectContaining({ beneficiary_uuid: ada.uuid, beneficiary_type: "person" }),
      ]);
    });

    it("lets the registry derive the program URI when the program changes", async () => {
      const ada = registry.addPerson();
      const enrollment = registry.addEnrollment({
        beneficiary_uuid: ada.uuid,
        beneficiary_type: "person",
        program_uuid: "program-a",
        program_uri: "urn:a",
      });
      await manager.synchronize();
      const { guid } = await local(enrollment.uuid);
      await submit("update-record", guid, { program_uuid: "program-b" });
      const update = jest.spyOn(MockRegistryClient.prototype, "updateEnrollment");
      update.mockClear();
      await manager.synchronize();
      expect(update.mock.calls[0][1]).toMatchObject({ program_uuid: "program-b" });
      expect(update.mock.calls[0][1]).not.toHaveProperty("program_uri");
    });
  });

  describe("review findings", () => {
    it("keeps a newer registry edit and an unsent device edit across a rebuild", async () => {
      const person = registry.addPerson({ contact_phone: "1" });
      const other = registry.addPerson({ contact_phone: "1" });
      await manager.synchronize();
      const edited = await local(person.uuid);
      await submit("update-individual", edited.guid, { contact_phone: "2" });

      registry.setTime("2099-01-01T00:00:00.000Z");
      registry.edit(other, { contact_phone: "REGISTRY" });
      await new ProjectionRebuildService(stores.eventStore, stores.entityStore, stores.events).rebuild();

      await manager.synchronize();
      await manager.synchronize();
      expect(registry.persons.get(person.uuid)!.contact_phone).toBe("2");
      expect(registry.persons.get(other.uuid)!.contact_phone).toBe("REGISTRY");
      expect((await local(other.uuid)).data.contact_phone).toBe("REGISTRY");
    });

    it("pushes an unsettled edit that is older than the push watermark", async () => {
      const person = registry.addPerson({ contact_phone: "1" });
      await manager.synchronize();
      const { guid } = await local(person.uuid);
      await submit("update-individual", guid, { contact_phone: "2" });
      const pair = await stores.entityStore.getEntity(guid);
      await stores.entityStore.saveEntity(pair!.initial, {
        ...pair!.modified,
        externalSync: { version: 0 },
        lastUpdated: "2020-01-01T00:00:00.000Z",
      });
      await stores.eventStore.setLastPushExternalSyncTimestamp("2099-01-01T00:00:00.000Z");

      await manager.synchronize();
      expect(registry.persons.get(person.uuid)!.contact_phone).toBe("2");
    });

    it("reports a persistent conflict each cycle and sends other records once", async () => {
      const guid = uuidv4();
      await submit("create-individual", guid, { given_name: "Ada" });
      await submit("create-individual", uuidv4(), { given_name: "Bo" });
      const create = jest.spyOn(MockRegistryClient.prototype, "createPerson");
      const send = create.getMockImplementation()!;
      create.mockImplementation(async (data) => {
        if (data.given_name === "Ada") throw new ConflictError("identifier already exists", 409);
        return send(data);
      });
      for (const pushed of [1, 0]) {
        const result = await manager.synchronize();
        expect(result).toMatchObject({ failed: 1, pushed, success: false });
        expect(result.errors).toContainEqual(expect.objectContaining({ entityGuid: guid, code: "PUSH_CONFLICT" }));
        expect(await stores.eventStore.getLastPushExternalSyncTimestamp()).toBe("");
      }
      expect(registry.persons.size).toBe(1);
    });

    it("retries a create that came back 409 and still sends its document", async () => {
      const guid = uuidv4();
      await submit("create-individual", guid, { given_name: "Ada", identity_documents: [passport("PP-9")] });
      const create = jest.spyOn(MockRegistryClient.prototype, "createPerson");
      const send = create.getMockImplementation()!;
      create.mockImplementationOnce(async (data) => {
        await send(data);
        throw new ConflictError("identifier already exists", 409);
      });

      const first = await manager.synchronize();
      expect(first.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PUSH_CONFLICT", retryable: true })]));
      expect(await stores.eventStore.getLastPushExternalSyncTimestamp()).toBe("");

      await manager.synchronize();
      const [created] = registry.persons.values();
      expect(registry.persons.size).toBe(1);
      expect(created.identity_documents).toHaveLength(1);
      expect((await byGuid(guid)).externalId).toBe(created.uuid);
    });

    it("does not put a removed member back when the group write response is lost", async () => {
      const ada = registry.addPerson({ given_name: "A" });
      const bo = registry.addPerson({ given_name: "B" });
      const group = registry.addGroup({ memberships: [registry.member(ada.uuid), registry.member(bo.uuid)] });
      await manager.synchronize();
      const groupGuid = (await local(group.uuid)).guid;
      const boGuid = (await local(bo.uuid)).guid;
      await submit("update-group", groupGuid, { name: "Renamed" });
      await submit("remove-member", groupGuid, { memberId: boGuid });

      registry.setTime(FUTURE);
      const update = jest.spyOn(MockRegistryClient.prototype, "updateGroup");
      const send = update.getMockImplementation()!;
      update.mockImplementationOnce(async (...args) => {
        await send(...args);
        throw new RetryableError("socket hang up");
      });
      await manager.synchronize();
      update.mockImplementation(send);

      await manager.synchronize();
      await manager.synchronize();
      const names = registry.groups.get(group.uuid)!.memberships!.map((m) => registry.persons.get(m.person_uuid!)!.given_name);
      expect(names).toEqual(["A"]);
      expect((await local<GroupDoc>(group.uuid)).memberIds).toHaveLength(1);
    });

    describe("registry edit after a group push lost its response", () => {
      const NAMES = ["A", "B", "C", "D", "E"] as const;
      type Name = (typeof NAMES)[number];

      /** Group of A, B and C, with D and E known to both sides but not members. */
      async function household() {
        registry.setTime(new Date(Date.now() - 60_000).toISOString());
        const people = NAMES.map((given_name) => registry.addPerson({ given_name }));
        const uuidOf = (name: Name) => people[NAMES.indexOf(name)].uuid;
        const nameOf = (uuid?: string) => NAMES[people.findIndex((person) => person.uuid === uuid)];
        const group = registry.addGroup({
          memberships: (["A", "B", "C"] as const).map((name) => registry.member(uuidOf(name))),
        });
        await manager.synchronize();
        const { guid } = await local(group.uuid);

        /** Both clocks run on wall time here, so the later step is the newer one. */
        const now = async () => {
          await new Promise((resolve) => setTimeout(resolve, 3));
          registry.setTime(new Date(Date.now() - 1000).toISOString());
        };
        const cycle = async () => {
          await now();
          const result = await manager.synchronize();
          await now();
          return result;
        };
        return {
          group,
          guid,
          cycle,
          deviceAdds: async (name: Name) =>
            submit("add-member", guid, {
              members: [{ guid: (await local(uuidOf(name))).guid, type: EntityType.Individual }],
            }),
          deviceRemoves: async (name: Name) =>
            submit("remove-member", guid, { memberId: (await local(uuidOf(name))).guid }),
          registryRemoves: async (name: Name) => {
            await now();
            registry.edit(group, {
              memberships: group.memberships!.filter((m) => m.person_uuid !== uuidOf(name)),
            });
          },
          registryAdds: async (name: Name) => {
            await now();
            const joined_at = new Date().toISOString();
            registry.edit(group, {
              memberships: [...group.memberships!, { ...registry.member(uuidOf(name)), joined_at }],
            });
            await now();
          },
          /** One cycle in which the nth call fails, by default after the registry applied it. */
          cycleLosing: async (method: "addMember" | "removeMember" | "updateGroup" | "getGroup", nth = 1, arrives = true) => {
            const spy = jest.spyOn(MockRegistryClient.prototype, method) as unknown as jest.SpyInstance;
            const send = spy.getMockImplementation()!;
            let calls = 0;
            spy.mockImplementation(async (...args: unknown[]) => {
              const fails = ++calls === nth;
              const response = fails && !arrives ? undefined : await send(...args);
              if (fails) throw new RetryableError("socket hang up");
              return response;
            });
            const result = await cycle();
            spy.mockImplementation(send);
            expect(calls).toBeGreaterThanOrEqual(nth);
            expect(result).toMatchObject({ success: false, failed: 1 });
          },
          /** Both sides hold `names` after the next cycle, and the one after changes nothing. */
          expectSettled: async (names: string) => {
            const cursor = await stores.eventStore.getLastPullExternalSyncTimestamp();
            const seenBefore = group.updated_at;
            expect(await cycle()).toMatchObject({ success: true, failed: 0 });
            await cycle();
            registry.writes.length = 0;
            expect(await cycle()).toMatchObject({ success: true, pulled: 0, pushed: 0, failed: 0 });
            expect(registry.writes).toEqual([]);

            const localNames = [];
            for (const memberGuid of (await byGuid<GroupDoc>(guid)).memberIds) {
              localNames.push(nameOf((await byGuid(memberGuid)).externalId));
            }
            expect({
              registry: group.memberships!.map((m) => nameOf(m.person_uuid)).sort().join(""),
              local: localNames.sort().join(""),
            }).toEqual({ registry: names, local: names });

            expect(registry.persons.size).toBe(NAMES.length);
            expect(registry.groups.size).toBe(1);
            const externalIds = (await stores.entityStore.getAllEntities()).map((pair) => pair.modified.externalId);
            expect(externalIds.sort()).toEqual([...registry.persons.keys(), group.uuid].sort());

            const advanced = await stores.eventStore.getLastPullExternalSyncTimestamp();
            expect(advanced > cursor).toBe(true);
            expect(advanced >= seenBefore).toBe(true);
          },
        };
      }

      it("keeps the removal of another member after a lost removeMember response", async () => {
        const home = await household();
        await home.deviceRemoves("B");
        await home.cycleLosing("removeMember");
        await home.registryRemoves("C");
        await home.expectSettled("A");
      });

      it("keeps the removal of another member after a lost addMember response", async () => {
        const home = await household();
        await home.deviceAdds("D");
        await home.cycleLosing("addMember");
        await home.registryRemoves("C");
        await home.expectSettled("ABD");
      });

      it("keeps the removal of another member after a lost updateGroup response", async () => {
        const home = await household();
        await submit("update-group", home.guid, { name: "Renamed" });
        await home.cycleLosing("updateGroup");
        await home.registryRemoves("C");
        await home.expectSettled("AB");
        expect(home.group.name).toBe("Renamed");
      });

      it("settles when the registry removes the same member as well", async () => {
        const home = await household();
        await home.registryRemoves("B");
        await home.deviceRemoves("B");
        await submit("update-group", home.guid, { name: "Renamed" });
        await home.cycleLosing("updateGroup");
        await home.registryRemoves("C");
        await home.expectSettled("A");
      });

      it("keeps the removal of a member that the interrupted push had added", async () => {
        const home = await household();
        await home.deviceAdds("D");
        await home.deviceAdds("E");
        await home.cycleLosing("addMember", 2);
        await home.registryRemoves("D");
        await home.expectSettled("ABCE");
      });

      it.each([
        ["", "ABC"],
        [" and the registry removed another", "AB"],
      ])("keeps a member that the device added back%s", async (_label, names) => {
        const home = await household();
        await home.deviceRemoves("B");
        await home.cycleLosing("removeMember");
        await home.deviceAdds("B");
        if (names === "AB") await home.registryRemoves("C");
        await home.expectSettled(names);
      });

      it.each([
        ["", false],
        [" and the next push broke off as well", true],
      ])("keeps the removal of a member that the device had just added%s", async (_label, failsAgain) => {
        const home = await household();
        await home.deviceAdds("D");
        await home.cycleLosing("addMember");
        if (failsAgain) await home.cycleLosing("getGroup");
        await home.deviceRemoves("D");
        await home.expectSettled("ABC");
      });

      it("keeps a member that the registry added after the device removed its own addition", async () => {
        const home = await household();
        await home.deviceAdds("D");
        await home.cycleLosing("addMember");
        await home.deviceRemoves("D");
        await home.registryRemoves("D");
        await home.registryAdds("D");
        await home.expectSettled("ABCD");
      });

      it("keeps a member that the registry added after the device removed an addition that never arrived", async () => {
        const home = await household();
        await home.deviceAdds("D");
        await home.cycleLosing("addMember", 1, false);
        await home.deviceRemoves("D");
        await home.registryAdds("D");
        await submit("update-group", home.guid, { name: "Renamed" });
        await home.expectSettled("ABCD");
        expect(home.group.name).toBe("Renamed");
      });

      it("keeps a removal that a device made offline before the addition was sent", async () => {
        const home = await household();
        await home.deviceAdds("D");
        const removedOffline = new Date().toISOString();
        await home.cycleLosing("addMember");
        const sent = home.group.memberships!.at(-1)!;
        sent.joined_at = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 3));
        await stores.events.submitForm({
          guid: uuidv4(),
          entityGuid: home.guid,
          type: "remove-member",
          data: { memberId: (await local(sent.person_uuid)).guid },
          timestamp: removedOffline,
          userId: "device",
          syncLevel: SyncLevel.REMOTE,
        });
        await home.expectSettled("ABC");
      });

      it("keeps a member that the registry added after the removal when the projection is rebuilt", async () => {
        const home = await household();
        await home.deviceAdds("D");
        await home.cycleLosing("addMember", 1, false);
        await home.deviceRemoves("D");
        await home.registryAdds("D");
        const { userId, guid: eventGuid, entityGuid, data } = (await stores.eventStore.getAllEvents()).at(-1)!;
        await stores.eventStore.logAuditEntry({
          guid: uuidv4(),
          timestamp: new Date().toISOString(),
          userId,
          action: "remove-member",
          eventGuid,
          entityGuid,
          changes: data,
          signature: "",
        });
        await home.expectSettled("ABCD");
      });

      it("keeps the last removal of a member that the device added and removed twice", async () => {
        const home = await household();
        await home.deviceAdds("D");
        await home.cycleLosing("addMember", 1, false);
        await home.deviceRemoves("D");
        await home.registryAdds("D");
        await home.deviceAdds("D");
        await home.deviceRemoves("D");
        await home.expectSettled("ABC");
      });

      it("keeps a member that the registry added when the device removed the person from another group", async () => {
        const home = await household();
        const [person] = [...registry.persons.values()].filter((p) => p.given_name === "D");
        const other = registry.addGroup({ memberships: [registry.member(person.uuid)] });
        await home.cycle();
        await home.deviceAdds("D");
        await home.cycleLosing("addMember", 1, false);
        await home.deviceRemoves("D");
        await home.registryAdds("D");
        await submit("remove-member", (await local(other.uuid)).guid, { memberId: (await local(person.uuid)).guid });
        await submit("update-group", home.guid, { name: "Renamed" });

        for (let i = 0; i < 3; i++) expect(await home.cycle()).toMatchObject({ success: true, failed: 0 });

        expect(home.group.memberships).toHaveLength(4);
        expect((await local<GroupDoc>(home.group.uuid)).memberIds).toHaveLength(4);
        expect(other.memberships).toEqual([]);
        expect((await local<GroupDoc>(other.uuid)).memberIds).toEqual([]);
      });

      it("keeps a member that the registry added back", async () => {
        const home = await household();
        await home.deviceRemoves("B");
        await home.cycleLosing("removeMember");
        await home.registryAdds("B");
        await home.expectSettled("ABC");
      });
    });

    it("keeps a member someone else added while our push added another", async () => {
      const [ada, bo, cy] = [registry.addPerson({ given_name: "A" }), registry.addPerson({ given_name: "B" }), registry.addPerson({ given_name: "C" })];
      const group = registry.addGroup({ memberships: [registry.member(ada.uuid)] });
      await manager.synchronize();
      const groupGuid = (await local(group.uuid)).guid;
      await submit("add-member", groupGuid, { members: [{ guid: (await local(bo.uuid)).guid, type: "individual" }] });

      const add = jest.spyOn(MockRegistryClient.prototype, "addMember");
      const send = add.getMockImplementation()!;
      add.mockImplementationOnce(async (uuid, personUuid, role) => {
        registry.edit(group, { memberships: [...(group.memberships ?? []), registry.member(cy.uuid)] });
        return send(uuid, personUuid, role);
      });
      await manager.synchronize();
      add.mockImplementation(send);

      await submit("update-group", groupGuid, { name: "Renamed" });
      await manager.synchronize();
      const names = registry.groups.get(group.uuid)!.memberships!.map((m) => registry.persons.get(m.person_uuid!)!.given_name).sort();
      expect(names).toEqual(["A", "B", "C"]);
      expect((await local<GroupDoc>(group.uuid)).memberIds).toHaveLength(3);
    });

    it("reports rejected credentials as unhealthy", async () => {
      jest.spyOn(MockRegistryClient.prototype, "health").mockResolvedValueOnce({ status: "ok" });
      const list = jest.spyOn(MockRegistryClient.prototype, "listPersons").mockRejectedValueOnce(new AuthError("Invalid client credentials", 401));
      const result = await adapter.healthCheck();
      expect(result.healthy).toBe(false);
      expect(result.message).toContain("Invalid client credentials");
      list.mockRestore();
    });
  });
});
