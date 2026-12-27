/**
 * @jest-environment jsdom
 */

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
import "fake-indexeddb/auto";
import "core-js/stable/structured-clone";
import { v4 as uuidv4 } from "uuid";
import { EntityStoreImpl } from "../../components/EntityStore";
import { EventStoreImpl } from "../../components/EventStore";
import { EntityStore, EventStore, FormSubmission, GroupDoc, RecordDoc, SyncLevel } from "../../interfaces/types";
import { IndexedDbEntityStorageAdapter } from "../../storage/IndexedDbEntityStorageAdapter";
import { IndexedDbEventStorageAdapter } from "../../storage/IndexedDbEventStorageAdapter";
import { EventApplierService } from "../EventApplierService";

const PAST = "2020-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

describe("EventApplierService – external sync", () => {
  let entityStore: EntityStore;
  let eventStore: EventStore;
  let service: EventApplierService;

  const submit = (form: Partial<FormSubmission>, options?: Parameters<EventApplierService["submitForm"]>[1]) =>
    service.submitForm(
      {
        guid: uuidv4(),
        entityGuid: uuidv4(),
        type: "create-individual",
        data: {},
        timestamp: new Date().toISOString(),
        userId: "user",
        syncLevel: SyncLevel.EXTERNAL,
        ...form,
      },
      options,
    );

  beforeEach(async () => {
    entityStore = new EntityStoreImpl(new IndexedDbEntityStorageAdapter());
    await entityStore.initialize();
    eventStore = new EventStoreImpl(new IndexedDbEventStorageAdapter());
    await eventStore.initialize();
    service = new EventApplierService(eventStore, entityStore);
  });

  afterEach(async () => {
    await entityStore.clearStore();
    await eventStore.clearStore();
  });

  describe("conflicts", () => {
    /** An entity whose version 1 is confirmed externally and that a device has since edited. */
    async function entityWithDeviceEdit(guid: string) {
      await submit({ entityGuid: guid, data: { name: "Original" } });
      const pair = (await entityStore.getEntity(guid))!;
      await entityStore.saveEntity(pair.initial, {
        ...pair.modified,
        externalSync: { version: pair.modified.version, revision: PAST },
      });
      await submit({
        entityGuid: guid,
        type: "update-individual",
        data: { name: "Device" },
        syncLevel: SyncLevel.REMOTE,
      });
      const edited = (await entityStore.getEntity(guid))!;
      expect(edited.initial!.version).toBe(edited.modified.version);
      expect(edited.modified.externalSync!.version).toBeLessThan(edited.modified.version);
    }

    it("keeps an accepted device edit when the external record is older", async () => {
      const guid = uuidv4();
      await entityWithDeviceEdit(guid);

      const result = await submit({
        entityGuid: guid,
        type: "update-individual",
        data: { name: "Stale external" },
        timestamp: PAST,
      });

      expect(result!.data.name).toBe("Device");
      expect(result!.externalSync!.version).not.toBe(result!.version);
    });

    it("applies a newer external record and settles the external state", async () => {
      const guid = uuidv4();
      await entityWithDeviceEdit(guid);

      const result = await submit({
        entityGuid: guid,
        type: "update-individual",
        data: { name: "Newer external" },
        timestamp: FUTURE,
      });

      expect(result!.data.name).toBe("Newer external");
      expect(result!.externalSync).toEqual({ version: result!.version, revision: PAST });
    });

    it("gives the result of a remote win a version of its own", async () => {
      const guid = uuidv4();
      await submit({ entityGuid: guid, data: { name: "Original" } });
      for (const name of ["Local 1", "Local 2"]) {
        await submit({ entityGuid: guid, type: "update-individual", data: { name }, syncLevel: SyncLevel.LOCAL });
      }
      const before = (await entityStore.getEntity(guid))!.modified.version;

      const result = await submit({
        entityGuid: guid,
        type: "update-individual",
        data: { name: "Remote" },
        timestamp: FUTURE,
      });

      expect(result!.version).toBeGreaterThan(before);
      expect((await entityStore.getEntity(guid))!.modified.data.name).toBe("Remote");
    });
  });

  describe("membership records", () => {
    const record = (individualGuid: string, endDate: string | null = null) => ({
      individualGuid,
      membershipTypes: ["member"],
      startDate: PAST,
      endDate,
    });
    const group = async (guid: string) => (await entityStore.getEntity(guid))!.modified as GroupDoc;

    it("replaces the membership from the group event alone", async () => {
      const guid = uuidv4();
      const [present, former] = [uuidv4(), uuidv4()];

      // The members do not exist yet: their own events may be on a later page.
      await submit({
        entityGuid: guid,
        type: "create-group",
        data: { name: "Home", membershipRecords: [record(present), record(former, PAST), record(guid)] },
      });
      expect((await group(guid)).memberIds).toEqual([present]);
      expect((await group(guid)).membershipRecords).toEqual([record(present), record(former, PAST)]);
      expect((await group(guid)).data).not.toHaveProperty("membershipRecords");

      await submit({ entityGuid: guid, type: "update-group", data: { name: "Renamed" } });
      expect((await group(guid)).memberIds).toEqual([present]);

      await submit({ entityGuid: guid, type: "update-group", data: { membershipRecords: [] } });
      expect((await group(guid)).memberIds).toEqual([]);
    });

    it("keeps nested groups, which membership records do not describe", async () => {
      const [guid, nested, person] = [uuidv4(), uuidv4(), uuidv4()];
      await submit({
        entityGuid: guid,
        type: "create-group",
        data: {
          name: "Outer",
          members: [
            { guid: nested, name: "Nested", type: "group" },
            { guid: person, name: "Person", type: "individual" },
          ],
        },
      });

      await submit({ entityGuid: guid, type: "update-group", data: { membershipRecords: [] } });

      expect((await group(guid)).memberIds).toEqual([nested]);
    });

    it("drops the record of a removed member", async () => {
      const [guid, a, b] = [uuidv4(), uuidv4(), uuidv4()];
      await submit({
        entityGuid: guid,
        type: "create-group",
        data: { name: "Home", membershipRecords: [record(a), record(b)] },
      });
      await submit({ entityGuid: guid, type: "remove-member", data: { memberId: a } });
      expect((await group(guid)).membershipRecords).toEqual([record(b)]);
    });

    it("only external sync may set group membership records", async () => {
      const guid = uuidv4();
      const member = uuidv4();
      const payload = {
        entityGuid: guid,
        type: "create-group" as const,
        data: { name: "Home", membershipRecords: [record(member)] },
      };

      await expect(submit({ ...payload, syncLevel: SyncLevel.REMOTE })).rejects.toMatchObject({
        code: "UNAUTHORIZED_MEMBER",
      });
      await expect(submit({ ...payload, syncLevel: SyncLevel.LOCAL })).rejects.toMatchObject({
        code: "UNAUTHORIZED_MEMBER",
      });
      expect(await entityStore.getEntity(guid)).toBeNull();

      await submit(payload);
      expect((await group(guid)).memberIds).toEqual([member]);
    });

    it("replays group membership records that were already accepted", async () => {
      const [guid, member] = [uuidv4(), uuidv4()];
      await service.replayEvent(
        {
          guid: uuidv4(),
          entityGuid: guid,
          type: "create-group",
          data: { name: "Home", membershipRecords: [record(member)] },
          timestamp: PAST,
          userId: "user",
          syncLevel: SyncLevel.REMOTE,
        },
        { replay: true },
      );
      expect((await group(guid)).memberIds).toEqual([member]);
    });

    it("applies the caller's scope to the records", async () => {
      const [guid, inside, outside] = [uuidv4(), uuidv4(), uuidv4()];
      await submit({ entityGuid: inside, data: { name: "In" } });
      await submit({ entityGuid: outside, data: { name: "Out" } });
      const options = { isMemberGuidAuthorized: async (g: string) => g !== outside };
      const attach = (individualGuid: string) =>
        submit(
          { entityGuid: guid, type: "create-group", data: { name: "G", membershipRecords: [record(individualGuid)] } },
          options,
        );

      await expect(attach(outside)).rejects.toMatchObject({ code: "UNAUTHORIZED_MEMBER" });
      await expect(attach(uuidv4())).rejects.toMatchObject({ code: "UNAUTHORIZED_MEMBER" });
      await attach(inside);
      expect((await group(guid)).memberIds).toEqual([inside]);
    });
  });

  describe("record parents", () => {
    it.each(["parentId", "parentGuid"])("links a record through data.%s", async (key) => {
      const [parent, guid] = [uuidv4(), uuidv4()];
      const result = (await submit({
        entityGuid: guid,
        type: "create-record",
        data: { name: "Enrollment", [key]: parent, externalId: "ext-1" },
      })) as RecordDoc;
      expect(result.parentEntityGuid).toBe(parent);
      expect(result.externalId).toBe("ext-1");
    });

    it("does not attach a record to a parent outside the caller's scope", async () => {
      const [outside, inside] = [uuidv4(), uuidv4()];
      await submit({ entityGuid: outside, data: { name: "Out" } });
      await submit({ entityGuid: inside, data: { name: "In" } });
      const options = { isMemberGuidAuthorized: async (g: string) => g === inside };
      const attach = (parentGuid: string) =>
        submit({ type: "create-record", data: { name: "R", parentGuid } }, options) as Promise<RecordDoc>;

      await expect(attach(outside)).rejects.toMatchObject({ code: "UNAUTHORIZED_PARENT" });
      expect((await attach(inside)).parentEntityGuid).toBe(inside);
    });
  });

  describe("members listed in a group event", () => {
    /** Replays history on a client, where every event is older than the store it lands in. */
    const replay = (form: Partial<FormSubmission>) =>
      submit({ timestamp: PAST, syncLevel: SyncLevel.REMOTE, ...form });

    it.each([
      ["create-group", { type: "individual" }],
      ["add-member", { type: "individual" }],
      ["add-member", { type: "individual", name: "Ada L." }],
    ])("%s with %j lets later updates to the member through", async (type, member) => {
      const [guid, groupGuid] = [uuidv4(), uuidv4()];
      await replay({ entityGuid: guid, data: { name: "Ada" } });
      if (type === "add-member") {
        await replay({ entityGuid: groupGuid, type: "create-group", data: { name: "Household" } });
      }
      await replay({ entityGuid: groupGuid, type, data: { name: "Household", members: [{ guid, ...member }] } });
      await replay({ entityGuid: guid, type: "update-individual", data: { name: "Ada King" } });

      expect((await entityStore.getEntity(guid))!.modified.name).toBe("Ada King");
      expect(((await entityStore.getEntity(groupGuid))!.modified as GroupDoc).memberIds).toEqual([guid]);
    });

    it("keeps a member edit inside a device group event unsettled", async () => {
      const guid = uuidv4();
      await submit({ entityGuid: guid, data: { name: "Ada", phone: "1" }, syncLevel: SyncLevel.EXTERNAL });
      const before = (await entityStore.getEntity(guid))!;
      expect(before.initial!.version).toBe(before.modified.version);

      await submit({
        type: "create-group",
        data: { name: "Home", members: [{ guid, type: "individual", name: "Ada", phone: "2" }] },
        syncLevel: SyncLevel.REMOTE,
      });

      const edited = (await entityStore.getEntity(guid))!;
      expect(edited.modified.data.phone).toBe("2");
      expect(edited.initial!.version).toBe(before.modified.version);
      expect(edited.initial!.version).not.toBe(edited.modified.version);
      expect(edited.initial!.data.phone).toBe("2");
    });

    it("settles a member edit that comes from external sync", async () => {
      const guid = uuidv4();
      await submit({ entityGuid: guid, data: { name: "Ada", phone: "1" }, syncLevel: SyncLevel.EXTERNAL });
      await submit({
        type: "create-group",
        data: { name: "Home", members: [{ guid, type: "individual", name: "Ada", phone: "2" }] },
        syncLevel: SyncLevel.EXTERNAL,
      });
      const edited = (await entityStore.getEntity(guid))!;
      expect(edited.modified.data.phone).toBe("2");
      expect(edited.initial!.version).toBe(edited.modified.version);
    });

    it("leaves the version of a member that is only referred to", async () => {
      const guid = uuidv4();
      await replay({ entityGuid: guid, data: { name: "Ada" } });
      await replay({ type: "create-group", data: { name: "Household", members: [{ guid, type: "individual" }] } });
      expect((await entityStore.getEntity(guid))!.modified).toMatchObject({ version: 1, name: "Ada" });
    });

    it("keeps local changes of a member pending", async () => {
      const guid = uuidv4();
      await replay({ entityGuid: guid, data: { name: "Ada" } });
      await submit({ entityGuid: guid, type: "update-individual", data: { name: "Mine" }, syncLevel: SyncLevel.LOCAL });
      await replay({ type: "create-group", data: { members: [{ guid, type: "individual", phone: "1" }] } });
      await replay({ entityGuid: guid, type: "update-individual", data: { name: "Older" } });

      const { initial, modified } = (await entityStore.getEntity(guid))!;
      expect(modified.name).toBe("Mine");
      expect(initial!.version).not.toBe(modified.version);
    });
  });
});
