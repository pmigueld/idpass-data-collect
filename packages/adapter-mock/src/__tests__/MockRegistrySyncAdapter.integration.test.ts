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
  EntityStoreImpl,
  EntityType,
  EventApplierService,
  EventStoreImpl,
  SyncLevel,
  type AuditLogEntry,
  type EffectiveScopeBody,
  type EntityPair,
  type EntityStorageAdapter,
  type EventStorageAdapter,
  type FormSubmission,
  type GroupDoc,
  type RecordDoc,
  type SearchCriteria,
} from "@idpass/data-collect-core";
import { v4 as uuidv4 } from "uuid";
import { MockRegistrySyncAdapter } from "../MockRegistrySyncAdapter";
import { MockRegistryClient, PreconditionFailedError } from "../MockRegistryClient";
import type { Enrollment, Group, Person } from "../types";

/**
 * In-memory EventStorageAdapter for real EventStoreImpl + EventApplierService integration tests.
 */
class InMemoryEventStorageAdapter implements EventStorageAdapter {
  private events: FormSubmission[] = [];
  private audits: AuditLogEntry[] = [];
  private lastRemote = "";
  private lastLocal = "";
  private lastPullExt = "";
  private lastPushExt = "";
  private lastScopeHash: string | null = null;
  private lastScope: EffectiveScopeBody | null = null;
  private hashAnchor: string | null = null;
  private metadata = new Map<string, string>();

  async initialize(): Promise<void> {}
  async closeConnection(): Promise<void> {}
  async getMetadataValue(key: string): Promise<string | null> {
    return this.metadata.get(key) ?? null;
  }
  async setMetadataValue(key: string, value: string): Promise<void> {
    this.metadata.set(key, value);
  }
  async deleteMetadataValue(key: string): Promise<void> {
    this.metadata.delete(key);
  }
  async listMetadataKeys(prefix?: string): Promise<string[]> {
    const keys = Array.from(this.metadata.keys());
    return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
  }
  async getPersistedHashAnchor(): Promise<string | null> {
    return this.hashAnchor;
  }
  async persistHashAnchor(hash: string): Promise<void> {
    this.hashAnchor = hash;
  }
  async saveEvents(forms: FormSubmission[]): Promise<string[]> {
    const guids: string[] = [];
    for (const form of forms) {
      this.events.push({ ...form });
      guids.push(form.guid);
    }
    return guids;
  }
  async getEvents(): Promise<FormSubmission[]> {
    return [...this.events];
  }
  async getEventsSince(timestamp: string | Date): Promise<FormSubmission[]> {
    const ts = timestamp instanceof Date ? timestamp.toISOString() : timestamp;
    return this.events.filter((e) => e.timestamp > ts);
  }
  async getEventsSincePagination(
    timestamp: string | Date,
    limit: number,
  ): Promise<{
    events: FormSubmission[];
    nextCursor: string | Date | null;
  }> {
    const ts = timestamp instanceof Date ? timestamp.toISOString() : timestamp;
    const filtered = this.events.filter((e) => e.timestamp > ts).slice(0, limit);
    return { events: filtered, nextCursor: null };
  }
  async saveAuditLog(entries: AuditLogEntry[]): Promise<void> {
    this.audits.push(...entries);
  }
  async getAuditLog(): Promise<AuditLogEntry[]> {
    return [...this.audits];
  }
  async getAuditTrailByEntityGuid(entityGuid: string): Promise<AuditLogEntry[]> {
    return this.audits.filter((a) => a.entityGuid === entityGuid);
  }
  async getLastRemoteSyncTimestamp(): Promise<string> {
    return this.lastRemote;
  }
  async setLastRemoteSyncTimestamp(ts: string): Promise<void> {
    this.lastRemote = ts;
  }
  async getLastLocalSyncTimestamp(): Promise<string> {
    return this.lastLocal;
  }
  async setLastLocalSyncTimestamp(ts: string): Promise<void> {
    this.lastLocal = ts;
  }
  async getLastPullExternalSyncTimestamp(): Promise<string> {
    return this.lastPullExt;
  }
  async setLastPullExternalSyncTimestamp(ts: string): Promise<void> {
    this.lastPullExt = ts;
  }
  async getLastPushExternalSyncTimestamp(): Promise<string> {
    return this.lastPushExt;
  }
  async setLastPushExternalSyncTimestamp(ts: string): Promise<void> {
    this.lastPushExt = ts;
  }
  async getLastScopeHash(): Promise<string | null> {
    return this.lastScopeHash;
  }
  async setLastScopeHash(hash: string): Promise<void> {
    this.lastScopeHash = hash;
  }
  async getLastScope(): Promise<EffectiveScopeBody | null> {
    return this.lastScope;
  }
  async setLastScope(scope: EffectiveScopeBody): Promise<void> {
    this.lastScope = scope;
  }
  async deleteEventsForEntity(entityGuid: string): Promise<number> {
    const before = this.events.length;
    this.events = this.events.filter((e) => e.entityGuid !== entityGuid);
    return before - this.events.length;
  }
  async isEventExisted(guid: string): Promise<boolean> {
    return this.events.some((e) => e.guid === guid);
  }
  async getMerkleRoot(): Promise<string> {
    return "";
  }
  async saveMerkleRoot(): Promise<void> {}
  async updateEventSyncLevel(id: string, syncLevel: SyncLevel): Promise<void> {
    const ev = this.events.find((e) => e.guid === id);
    if (ev) ev.syncLevel = syncLevel;
  }
  async updateAuditLogSyncLevel(): Promise<void> {}
  async clearStore(): Promise<void> {
    this.events = [];
    this.audits = [];
  }
  async updateSyncLevelFromEvents(): Promise<void> {}
  async getAuditLogsSince(): Promise<AuditLogEntry[]> {
    return [];
  }
}

/**
 * In-memory EntityStorageAdapter for real EntityStoreImpl integration tests.
 */
class InMemoryEntityStorageAdapter implements EntityStorageAdapter {
  private map = new Map<string, EntityPair>();
  private duplicates: Array<{ entityGuid: string; duplicateGuid: string }> = [];

  async initialize(): Promise<void> {}
  async closeConnection(): Promise<void> {}
  async saveEntity(entityPair: EntityPair): Promise<void> {
    this.map.set(entityPair.guid, structuredClone(entityPair));
  }
  async getEntity(id: string): Promise<EntityPair | null> {
    const p = this.map.get(id);
    return p ? structuredClone(p) : null;
  }
  async getAllEntities(): Promise<EntityPair[]> {
    return Array.from(this.map.values()).map((p) => structuredClone(p));
  }
  async getModifiedEntitiesSince(timestamp: string): Promise<EntityPair[]> {
    return Array.from(this.map.values())
      .filter((p) => p.modified.lastUpdated > timestamp)
      .map((p) => structuredClone(p));
  }
  async getEntitiesByType(type: EntityType): Promise<EntityPair[]> {
    return Array.from(this.map.values())
      .filter((p) => p.modified.type === type)
      .map((p) => structuredClone(p));
  }
  async markEntityAsSynced(id: string): Promise<void> {
    const p = this.map.get(id);
    if (p) p.initial = structuredClone(p.modified);
  }
  async deleteEntity(id: string): Promise<void> {
    this.map.delete(id);
  }
  async searchEntities(_criteria: SearchCriteria): Promise<EntityPair[]> {
    return this.getAllEntities();
  }
  async getEntityByExternalId(externalId: string): Promise<EntityPair | null> {
    for (const pair of this.map.values()) {
      if (pair.modified.externalId === externalId) {
        return structuredClone(pair);
      }
    }
    return null;
  }
  async clearStore(): Promise<void> {
    this.map.clear();
  }
  async savePotentialDuplicates(
    duplicates: Array<{ entityGuid: string; duplicateGuid: string }>,
  ): Promise<void> {
    this.duplicates.push(...duplicates);
  }
  async getPotentialDuplicates(): Promise<Array<{ entityGuid: string; duplicateGuid: string }>> {
    return [...this.duplicates];
  }
  async resolvePotentialDuplicates(): Promise<void> {}
}

describe("MockRegistrySyncAdapter — 2nd-cycle integration with real EventApplierService & EntityStore", () => {
  let eventStore: EventStoreImpl;
  let entityStore: EntityStoreImpl;
  let eventApplier: EventApplierService;
  let adapter: MockRegistrySyncAdapter;

  beforeEach(async () => {
    const eventStorage = new InMemoryEventStorageAdapter();
    const entityStorage = new InMemoryEntityStorageAdapter();
    eventStore = new EventStoreImpl(eventStorage);
    entityStore = new EntityStoreImpl(entityStorage);
    await eventStore.initialize();
    await entityStore.initialize();
    eventApplier = new EventApplierService(eventStore, entityStore);
    adapter = new MockRegistrySyncAdapter(eventStore, eventApplier);

    await adapter.initialize({
      url: "http://mock-registry:9999",
      clientId: "mock-client",
      clientSecret: "mock-secret",
      identifierScheme: "urn:mock:vocab:id-type",
      dcIdentifierType: "dc_guid",
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("Cycle 1 & Cycle 2 pull: keeps same externalId as 1 entity, links & removes memberships, links enrollments, and advances watermark using remote updated_at", async () => {
    const personUuid = "p-ada-001";
    const groupUuid = "g-lovelace-001";
    const enrollmentUuid = "e-cash-001";

    const t1 = "2025-01-01T10:00:00.000Z";
    const t2 = "2025-01-01T12:00:00.000Z";

    const remotePersonV1: Person = {
      uuid: personUuid,
      given_name: "Ada",
      family_name: "Lovelace",
      preferred_name: "Augusta",
      gender: "2",
      nationality: "GB",
      created_at: t1,
      updated_at: t1,
      identifiers: [
        {
          identifier_type: "system_id",
          identifier_value: "sys-1",
          identifier_scheme_id: "urn:mock:vocab:id-type",
        },
        {
          identifier_type: "national_id_number",
          identifier_value: "NID-001",
          identifier_scheme_id: "urn:mock:vocab:id-type",
        },
      ],
    };

    const remoteGroupV1: Group = {
      uuid: groupUuid,
      name: "Lovelace Household",
      group_type: "household",
      formation_date: "1835-07-08",
      created_at: t1,
      updated_at: t1,
      memberships: [{ person_uuid: personUuid, role: "head", joined_at: t1, ended_at: null }],
    };

    const remoteEnrollmentV1: Enrollment = {
      uuid: enrollmentUuid,
      beneficiary_uuid: groupUuid,
      beneficiary_type: "group",
      program_uri: "urn:mock:program:cash-transfer",
      enrollment_status: "active",
      enrollment_date: "2025-01-01",
      created_at: t1,
      updated_at: t1,
    };

    const listPersonsSpy = jest
      .spyOn(MockRegistryClient.prototype, "listPersons")
      .mockResolvedValueOnce({ items: [remotePersonV1], total: 1, limit: 100, offset: 0, next_offset: null });
    const listGroupsSpy = jest
      .spyOn(MockRegistryClient.prototype, "listGroups")
      .mockResolvedValueOnce({ items: [remoteGroupV1], total: 1, limit: 100, offset: 0, next_offset: null });
    const listEnrollmentsSpy = jest
      .spyOn(MockRegistryClient.prototype, "listEnrollments")
      .mockResolvedValueOnce({ items: [remoteEnrollmentV1], total: 1, limit: 100, offset: 0, next_offset: null });

    // --- Cycle 1 Pull ---
    const r1 = await adapter.pull();
    expect(r1.success).toBe(true);
    expect(r1.pulled).toBe(3);

    const watermark1 = await eventStore.getLastPullExternalSyncTimestamp();
    expect(watermark1).toBe(t1);

    const allAfterC1 = await entityStore.getAllEntities();
    expect(allAfterC1).toHaveLength(3);

    const pulledPerson = await entityStore.getEntityByExternalId(personUuid);
    expect(pulledPerson).not.toBeNull();
    expect(pulledPerson!.modified.data.given_name).toBe("Ada");
    expect(pulledPerson!.modified.data.gender).toBe("2");
    expect(pulledPerson!.modified.identifiers).toEqual([
      { type: "national_id_number", value: "NID-001", expiryDate: null },
    ]);

    const pulledGroupPair = await entityStore.getEntityByExternalId(groupUuid);
    expect(pulledGroupPair).not.toBeNull();
    const pulledGroup = pulledGroupPair!.modified as GroupDoc;
    expect(pulledGroup.memberIds).toContain(pulledPerson!.guid);

    const pulledEnrollmentPair = await entityStore.getEntityByExternalId(enrollmentUuid);
    expect(pulledEnrollmentPair).not.toBeNull();
    const pulledEnrollment = pulledEnrollmentPair!.modified as RecordDoc;
    expect(pulledEnrollment.type).toBe(EntityType.Record);
    expect(pulledEnrollment.parentEntityGuid).toBe(pulledGroup.guid);

    // --- Cycle 2 Pull: remote updates person & removes member (empty memberships[]) ---
    const remotePersonV2: Person = {
      ...remotePersonV1,
      preferred_name: "Ada King",
      updated_at: t2,
    };
    const remoteGroupV2: Group = {
      ...remoteGroupV1,
      name: "Lovelace-King Household",
      memberships: [],
      updated_at: t2,
    };

    listPersonsSpy.mockResolvedValueOnce({
      items: [remotePersonV2],
      total: 1,
      limit: 100,
      offset: 0,
      next_offset: null,
    });
    listGroupsSpy.mockResolvedValueOnce({
      items: [remoteGroupV2],
      total: 1,
      limit: 100,
      offset: 0,
      next_offset: null,
    });
    listEnrollmentsSpy.mockResolvedValueOnce({
      items: [],
      total: 0,
      limit: 100,
      offset: 0,
      next_offset: null,
    });

    const r2 = await adapter.pull(watermark1);
    expect(r2.success).toBe(true);
    expect(r2.pulled).toBe(2);

    const allAfterC2 = await entityStore.getAllEntities();
    expect(allAfterC2).toHaveLength(3);

    const updatedPerson = await entityStore.getEntityByExternalId(personUuid);
    expect(updatedPerson!.guid).toBe(pulledPerson!.guid);
    expect(updatedPerson!.modified.data.preferred_name).toBe("Ada King");

    const updatedGroupPair = await entityStore.getEntityByExternalId(groupUuid);
    const updatedGroup = updatedGroupPair!.modified as GroupDoc;
    expect(updatedGroup.guid).toBe(pulledGroup.guid);
    expect(updatedGroup.data.name).toBe("Lovelace-King Household");
    expect(updatedGroup.memberIds).not.toContain(pulledPerson!.guid);

    const watermark2 = await eventStore.getLastPullExternalSyncTimestamp();
    expect(watermark2).toBe(t2);
  });

  it("Conflict preservation: newer local edit on group is not clobbered by older remote pull", async () => {
    const groupUuid = "g-conflict-001";
    const t1 = "2025-01-01T10:00:00.000Z";

    jest
      .spyOn(MockRegistryClient.prototype, "listPersons")
      .mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0, next_offset: null });
    jest
      .spyOn(MockRegistryClient.prototype, "listEnrollments")
      .mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0, next_offset: null });

    const listGroupsSpy = jest
      .spyOn(MockRegistryClient.prototype, "listGroups")
      .mockResolvedValueOnce({
        items: [
          {
            uuid: groupUuid,
            name: "Original Name",
            group_type: "household",
            created_at: t1,
            updated_at: t1,
            memberships: [],
          },
        ],
        total: 1,
        limit: 100,
        offset: 0,
        next_offset: null,
      });

    await adapter.pull();
    const pulled = await entityStore.getEntityByExternalId(groupUuid);
    expect(pulled).not.toBeNull();

    // Local edit with a newer timestamp
    await eventApplier.submitForm({
      guid: uuidv4(),
      entityGuid: pulled!.guid,
      type: "update-group",
      data: { name: "Newer Local Name" },
      timestamp: new Date(Date.now() + 60_000).toISOString(),
      userId: "field-user",
      syncLevel: SyncLevel.LOCAL,
    });

    // Older remote update arrives
    listGroupsSpy.mockResolvedValueOnce({
      items: [
        {
          uuid: groupUuid,
          name: "Stale Remote Name",
          group_type: "household",
          created_at: t1,
          updated_at: "2025-01-01T11:00:00.000Z",
          memberships: [],
        },
      ],
      total: 1,
      limit: 100,
      offset: 0,
      next_offset: null,
    });

    await adapter.pull();
    const afterConflict = await entityStore.getEntityByExternalId(groupUuid);
    expect(afterConflict!.modified.data.name).toBe("Newer Local Name");
  });

  it("Cycle 1 & Cycle 2 push: normalizes Form.io values, pushes dc_guid & identity_documents, marks synced after PATCH, and skips 412", async () => {
    const personGuid = uuidv4();
    await eventApplier.submitForm({
      guid: uuidv4(),
      entityGuid: personGuid,
      type: "create-individual",
      data: {
        entityName: "individual",
        given_name: "Alan",
        family_name: "Turing",
        date_of_birth: "1912-06-23T00:00:00.000Z",
        gender: "1",
        marital_status: "",
        identity_documents: [
          {
            document_type: "passport",
            issuing_authority: "UK Passport Office",
            identifier: {
              identifier_type: "passport_number",
              identifier_value: "PP-001",
              identifier_scheme_id: "urn:mock:vocab:id-type",
            },
          },
        ],
      },
      timestamp: new Date().toISOString(),
      userId: "field-user",
      syncLevel: SyncLevel.LOCAL,
    });

    const createPersonSpy = jest
      .spyOn(MockRegistryClient.prototype, "createPerson")
      .mockResolvedValueOnce({
        uuid: "remote-alan-001",
        given_name: "Alan",
        family_name: "Turing",
        gender: "1",
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
        identifiers: [
          {
            identifier_type: "dc_guid",
            identifier_value: personGuid,
            identifier_scheme_id: "urn:mock:vocab:id-type",
          },
        ],
      });
    const addDocSpy = jest
      .spyOn(MockRegistryClient.prototype, "addIdentityDocument")
      .mockResolvedValueOnce({
        document_type: "passport",
        issuing_authority: "UK Passport Office",
      });

    // Cycle 1 push -> POST + addIdentityDocument
    const p1 = await adapter.push([]);
    expect(p1.success).toBe(true);
    expect(p1.pushed).toBe(1);
    expect(createPersonSpy).toHaveBeenCalledTimes(1);
    const sentPayload = createPersonSpy.mock.calls[0][0];
    expect(sentPayload.date_of_birth).toBe("1912-06-23");
    expect(sentPayload.marital_status).toBeNull();
    expect(sentPayload.identifiers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          identifier_type: "dc_guid",
          identifier_value: personGuid,
        }),
      ]),
    );
    expect(
      sentPayload.identifiers?.some((i) => i.identifier_type === "system_id"),
    ).toBe(false);
    expect(addDocSpy).toHaveBeenCalledWith(
      "remote-alan-001",
      expect.objectContaining({ document_type: "passport" }),
    );

    // Cycle 2 push without local edits -> no-op (0 pushed)
    const p2 = await adapter.push([]);
    expect(p2.success).toBe(true);
    expect(p2.pushed).toBe(0);

    // Local edit -> PATCH with If-Match + markEntityAsSynced
    await new Promise((resolve) => setTimeout(resolve, 10));
    await eventApplier.submitForm({
      guid: uuidv4(),
      entityGuid: personGuid,
      type: "update-individual",
      data: { preferred_name: "Alan M." },
      timestamp: new Date().toISOString(),
      userId: "field-user",
      syncLevel: SyncLevel.LOCAL,
    });

    const getPersonSpy = jest
      .spyOn(MockRegistryClient.prototype, "getPerson")
      .mockResolvedValueOnce({
        uuid: "remote-alan-001",
        given_name: "Alan",
        family_name: "Turing",
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:00Z",
        identifiers: [
          {
            identifier_type: "dc_guid",
            identifier_value: personGuid,
            identifier_scheme_id: "urn:mock:vocab:id-type",
          },
        ],
      });
    const updatePersonSpy = jest
      .spyOn(MockRegistryClient.prototype, "updatePerson")
      .mockResolvedValueOnce({
        uuid: "remote-alan-001",
        given_name: "Alan",
        family_name: "Turing",
        preferred_name: "Alan M.",
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T01:00:00Z",
      });
    addDocSpy.mockResolvedValueOnce({ document_type: "passport" });

    const p3 = await adapter.push([]);
    expect(p3.success).toBe(true);
    expect(p3.pushed).toBe(1);
    expect(getPersonSpy).toHaveBeenCalledWith("remote-alan-001");
    expect(updatePersonSpy).toHaveBeenCalledWith(
      "remote-alan-001",
      expect.objectContaining({ preferred_name: "Alan M." }),
      "2025-01-01T00:00:00Z",
    );

    // Verify entity was marked synced (initial.version === modified.version)
    const syncedPair = await entityStore.getEntity(personGuid);
    expect(syncedPair!.initial!.version).toBe(syncedPair!.modified.version);

    // 412 conflict skips cleanly
    await new Promise((resolve) => setTimeout(resolve, 10));
    await eventApplier.submitForm({
      guid: uuidv4(),
      entityGuid: personGuid,
      type: "update-individual",
      data: { preferred_name: "Conflict Edit" },
      timestamp: new Date().toISOString(),
      userId: "field-user",
      syncLevel: SyncLevel.LOCAL,
    });

    getPersonSpy.mockResolvedValueOnce({
      uuid: "remote-alan-001",
      created_at: "2025-01-01T00:00:00Z",
      updated_at: "2025-01-01T01:00:00Z",
    });
    updatePersonSpy.mockRejectedValueOnce(new PreconditionFailedError("412"));

    const p4 = await adapter.push([]);
    expect(p4.success).toBe(true);
    expect(p4.skipped).toBe(1);
    expect(p4.failed).toBe(0);
  });

  it("healthCheck() returns unhealthy when remote returns db: 'error' or 503", async () => {
    const healthSpy = jest
      .spyOn(MockRegistryClient.prototype, "health")
      .mockResolvedValueOnce({ status: "ok", db: "error" });

    const r1 = await adapter.healthCheck();
    expect(r1.healthy).toBe(false);

    healthSpy.mockRejectedValueOnce(new Error("503 Service Unavailable"));
    const r2 = await adapter.healthCheck();
    expect(r2.healthy).toBe(false);
  });
});
