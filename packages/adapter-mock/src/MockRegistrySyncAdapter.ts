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
  createLogger,
  EntityType,
  SyncLevel,
  type AdapterDescriptor,
  type EntityDoc,
  type EntityPair,
  type EntityPushPayload,
  type EventStore,
  type ExternalSyncAdapterV2,
  type GroupDoc,
  type HealthCheckResult,
  type IdentifierRecord,
  type MembershipRecord,
  type RecordDoc,
  type SyncError,
  type SyncResult,
} from "@idpass/data-collect-core";
import { EventApplierService } from "@idpass/data-collect-core";
import { v4 as uuidv4 } from "uuid";
import { mockConfigSchema, type MockConfig } from "./config";
import {
  AuthError,
  ConflictError,
  MockRegistryClient,
  NonRetryableError,
  NotFoundError,
  PreconditionFailedError,
  RetryableError,
} from "./MockRegistryClient";
import {
  MOCK_SYNC_USER_ID,
  personToFormSubmission,
} from "./pullTransformers/personToFormSubmission";
import { groupToFormSubmission } from "./pullTransformers/groupToFormSubmission";
import { enrollmentToFormSubmission } from "./pullTransformers/enrollmentToFormSubmission";
import {
  buildPushIdentifiers,
  individualToPersonCreate,
  individualToPersonUpdate,
} from "./pushTransformers/individualToPerson";
import {
  groupToGroupCreate,
  groupToGroupUpdate,
} from "./pushTransformers/groupToGroup";
import {
  recordToEnrollmentCreate,
  recordToEnrollmentUpdate,
} from "./pushTransformers/recordToEnrollment";
import type { Group, Identifier, IdentityDocument, Membership } from "./types";

const log = createLogger("adapter-mock:v2");

/** Default page size for list endpoints. */
const DEFAULT_PAGE_SIZE = 100;

/** Safety cap on pagination loops to prevent infinite loops on misbehaving servers. */
const MAX_PAGES = 10_000;

function toIdentifierRecords(identifiers?: Identifier[]): IdentifierRecord[] {
  if (!Array.isArray(identifiers)) return [];
  return identifiers
    .filter((id) => !!id && id.identifier_type !== "system_id" && !!id.identifier_value)
    .map((id) => ({
      type: id.identifier_type,
      value: id.identifier_value,
      expiryDate: null,
    }));
}

/**
 * Mock Registry V2 sync adapter.
 *
 * Implements `ExternalSyncAdapterV2` against the Python mock registry server
 * (`examples/mock-server`). Uses the same protocol the production adapters
 * follow (OAuth2 + REST + optimistic concurrency) so it works as a reference
 * implementation for new adapters.
 */
export class MockRegistrySyncAdapter implements ExternalSyncAdapterV2 {
  private config: MockConfig | null = null;
  private client: MockRegistryClient | null = null;

  constructor(
    private readonly eventStore: EventStore,
    private readonly eventApplierService: EventApplierService,
  ) {}

  // ==================== Descriptor ====================

  descriptor(): AdapterDescriptor {
    return {
      type: "mock",
      version: "2.1.0",
      capabilities: ["push", "pull"],
      configSchema: mockConfigSchema,
    };
  }

  // ==================== Lifecycle ====================

  async initialize(config: Record<string, unknown>): Promise<void> {
    const parsed = mockConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new Error(`Invalid mock adapter config: ${parsed.error.message}`);
    }
    this.config = parsed.data;

    this.client = new MockRegistryClient({
      baseUrl: this.config.url,
      clientId: this.config.clientId,
      clientSecret: this.config.clientSecret,
      timeout: this.config.timeout,
      useJsonLd: this.config.useJsonLd,
    });

    log.info({ baseUrl: this.config.url }, "Mock registry adapter initialized");
  }

  async healthCheck(): Promise<HealthCheckResult> {
    if (!this.client) {
      return { healthy: false, message: "Not initialized" };
    }

    const startTime = Date.now();
    try {
      const result = await this.client.health();
      const healthy =
        (result.status === "ok" || result.status === "healthy") &&
        result.db !== "error";
      return {
        healthy,
        latency: Date.now() - startTime,
        message: `Mock registry reports status=${result.status}${
          result.db ? `, db=${result.db}` : ""
        }`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        healthy: false,
        latency: Date.now() - startTime,
        message,
      };
    }
  }

  async disconnect(): Promise<void> {
    this.client?.clearToken();
    this.client = null;
    this.config = null;
  }

  // ==================== Pull ====================

  async pull(since?: string): Promise<SyncResult> {
    const startTime = Date.now();

    if (!this.client || !this.config) {
      return this.notInitializedResult(startTime);
    }

    const effectiveSince = since && since.length > 0 ? since : undefined;
    const errors: SyncError[] = [];
    let pulled = 0;
    let failed = 0;
    let skipped = 0;
    let maxUpdatedAt: string | undefined;

    const trackUpdatedAt = (ts?: string) => {
      if (!ts) return;
      if (!maxUpdatedAt || ts > maxUpdatedAt) {
        maxUpdatedAt = ts;
      }
    };

    // 1. Persons first so group memberships & enrollments can resolve person GUIDs.
    try {
      const r = await this.pullPersons(effectiveSince);
      pulled += r.pulled;
      failed += r.failed;
      skipped += r.skipped;
      errors.push(...r.errors);
      trackUpdatedAt(r.maxUpdatedAt);
    } catch (error) {
      failed++;
      errors.push(this.toSyncError(error, "PULL_PERSONS_FAILED"));
    }

    // 2. Groups + GroupMembership reconciliation.
    try {
      const r = await this.pullGroups(effectiveSince);
      pulled += r.pulled;
      failed += r.failed;
      skipped += r.skipped;
      errors.push(...r.errors);
      trackUpdatedAt(r.maxUpdatedAt);
    } catch (error) {
      failed++;
      errors.push(this.toSyncError(error, "PULL_GROUPS_FAILED"));
    }

    // 3. Enrollments (linked to resolved person/group beneficiary GUIDs).
    try {
      const r = await this.pullEnrollments(effectiveSince);
      pulled += r.pulled;
      failed += r.failed;
      skipped += r.skipped;
      errors.push(...r.errors);
      trackUpdatedAt(r.maxUpdatedAt);
    } catch (error) {
      failed++;
      errors.push(this.toSyncError(error, "PULL_ENROLLMENTS_FAILED"));
    }

    if (failed === 0 && (pulled > 0 || effectiveSince)) {
      const candidate = maxUpdatedAt ?? effectiveSince;
      if (candidate) {
        const prev = await this.eventStore.getLastPullExternalSyncTimestamp();
        if (!prev || candidate > prev) {
          await this.eventStore.setLastPullExternalSyncTimestamp(candidate);
        }
      }
    }

    return {
      success: failed === 0,
      pushed: 0,
      pulled,
      failed,
      skipped,
      errors,
      duration: Date.now() - startTime,
    };
  }

  private async pullPersons(since?: string): Promise<{
    pulled: number;
    failed: number;
    skipped: number;
    errors: SyncError[];
    maxUpdatedAt?: string;
  }> {
    const config = this.config!;
    const client = this.client!;
    const entityStore = this.eventApplierService.getEntityStore();

    let offset = 0;
    let pulled = 0;
    let failed = 0;
    let skipped = 0;
    let maxUpdatedAt: string | undefined;
    const errors: SyncError[] = [];

    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await client.listPersons({
        updatedSince: since,
        limit: DEFAULT_PAGE_SIZE,
        offset,
      });

      if (!response || !Array.isArray(response.items)) {
        log.warn({ offset }, "Malformed person list response, aborting page loop");
        break;
      }

      if (response.items.length === 0) {
        break;
      }

      for (const person of response.items) {
        if (!person || !person.uuid) {
          skipped++;
          continue;
        }

        try {
          const externalId = person.uuid;
          const existing = await entityStore.getEntityByExternalId(externalId);
          const formSubmission = personToFormSubmission(
            person,
            config.identifierScheme,
            config.dcIdentifierType,
            existing?.guid,
            config.fieldMappings,
          );

          if (!formSubmission) {
            skipped++;
            continue;
          }

          await this.eventApplierService.submitForm(formSubmission);

          // Persist structured EntityDoc.identifiers if present
          const identifierRecords = toIdentifierRecords(person.identifiers);
          if (identifierRecords.length > 0) {
            await this.attachEntityMetadata(formSubmission.entityGuid, {
              identifiers: identifierRecords,
            });
          }

          pulled++;
          if (person.updated_at && (!maxUpdatedAt || person.updated_at > maxUpdatedAt)) {
            maxUpdatedAt = person.updated_at;
          }
        } catch (error) {
          failed++;
          errors.push(this.toSyncError(error, "PULL_PERSON_FAILED"));
        }
      }

      if (response.next_offset === null || response.next_offset === undefined) {
        break;
      }
      if (response.items.length < DEFAULT_PAGE_SIZE) {
        break;
      }
      offset = response.next_offset;
    }

    return { pulled, failed, skipped, errors, maxUpdatedAt };
  }

  private async pullGroups(since?: string): Promise<{
    pulled: number;
    failed: number;
    skipped: number;
    errors: SyncError[];
    maxUpdatedAt?: string;
  }> {
    const config = this.config!;
    const client = this.client!;
    const entityStore = this.eventApplierService.getEntityStore();

    let offset = 0;
    let pulled = 0;
    let failed = 0;
    let skipped = 0;
    let maxUpdatedAt: string | undefined;
    const errors: SyncError[] = [];

    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await client.listGroups({
        updatedSince: since,
        limit: DEFAULT_PAGE_SIZE,
        offset,
      });

      if (!response || !Array.isArray(response.items)) {
        log.warn({ offset }, "Malformed group list response, aborting page loop");
        break;
      }

      if (response.items.length === 0) {
        break;
      }

      for (const group of response.items) {
        if (!group || !group.uuid) {
          skipped++;
          continue;
        }

        try {
          const externalId = group.uuid;
          const existing = await entityStore.getEntityByExternalId(externalId);
          const existingPair = existing ? await entityStore.getEntity(existing.guid) : null;
          const hadUnpushedLocalEdits =
            existingPair !== null &&
            (existingPair.initial === null ||
              existingPair.initial.version !== existingPair.modified.version);
          const prevVersion = existingPair?.modified.version;

          const formSubmission = groupToFormSubmission(
            group,
            config.identifierScheme,
            config.dcIdentifierType,
            existing?.guid,
            config.fieldMappings,
          );

          if (!formSubmission) {
            skipped++;
            continue;
          }

          const applied = await this.eventApplierService.submitForm(formSubmission);
          const localWon =
            prevVersion !== undefined && applied !== null && applied.version === prevVersion;

          if (!hadUnpushedLocalEdits && !localWon) {
            await this.reconcilePulledGroupMemberships(formSubmission.entityGuid, group);
          }

          const identifierRecords = toIdentifierRecords(group.identifiers);
          if (identifierRecords.length > 0) {
            await this.attachEntityMetadata(formSubmission.entityGuid, {
              identifiers: identifierRecords,
            });
          }

          pulled++;
          if (group.updated_at && (!maxUpdatedAt || group.updated_at > maxUpdatedAt)) {
            maxUpdatedAt = group.updated_at;
          }
        } catch (error) {
          failed++;
          errors.push(this.toSyncError(error, "PULL_GROUP_FAILED"));
        }
      }

      if (response.next_offset === null || response.next_offset === undefined) {
        break;
      }
      if (response.items.length < DEFAULT_PAGE_SIZE) {
        break;
      }
      offset = response.next_offset;
    }

    return { pulled, failed, skipped, errors, maxUpdatedAt };
  }

  private async reconcilePulledGroupMemberships(
    groupGuid: string,
    group: Group,
  ): Promise<void> {
    if (!Array.isArray(group.memberships)) {
      return;
    }

    const entityStore = this.eventApplierService.getEntityStore();
    const pair = await entityStore.getEntity(groupGuid);
    if (!pair || pair.modified.type !== EntityType.Group) {
      return;
    }

    const currentGroup = pair.modified as GroupDoc;
    const currentMemberIds = new Set(currentGroup.memberIds ?? []);
    const activeRemoteMemberGuids = new Set<string>();
    const membershipRecords: MembershipRecord[] = [];

    for (const m of group.memberships) {
      if (!m.person_uuid) continue;
      const memberEntity = await entityStore.getEntityByExternalId(m.person_uuid);
      if (!memberEntity) continue;

      const endedAt = m.ended_at ?? m.end_date ?? null;
      const startedAt = m.joined_at ?? m.start_date;

      if (endedAt) {
        if (currentMemberIds.has(memberEntity.guid)) {
          await this.eventApplierService.submitForm({
            guid: uuidv4(),
            entityGuid: groupGuid,
            type: "remove-member",
            data: { memberId: memberEntity.guid },
            timestamp: group.updated_at ?? new Date().toISOString(),
            userId: MOCK_SYNC_USER_ID,
            syncLevel: SyncLevel.EXTERNAL,
          });
          currentMemberIds.delete(memberEntity.guid);
        }
      } else {
        activeRemoteMemberGuids.add(memberEntity.guid);
        if (!currentMemberIds.has(memberEntity.guid)) {
          await this.eventApplierService.submitForm({
            guid: uuidv4(),
            entityGuid: groupGuid,
            type: "add-member",
            data: {
              members: [
                {
                  guid: memberEntity.guid,
                  type: EntityType.Individual,
                },
              ],
            },
            timestamp: group.updated_at ?? new Date().toISOString(),
            userId: MOCK_SYNC_USER_ID,
            syncLevel: SyncLevel.EXTERNAL,
          });
          currentMemberIds.add(memberEntity.guid);
        }
        membershipRecords.push({
          individualGuid: memberEntity.guid,
          membershipTypes: m.role ? [m.role] : [],
          startDate: startedAt ?? group.created_at ?? new Date().toISOString(),
          endDate: endedAt ?? null,
        });
      }
    }

    for (const localMemberGuid of Array.from(currentMemberIds)) {
      if (!activeRemoteMemberGuids.has(localMemberGuid)) {
        await this.eventApplierService.submitForm({
          guid: uuidv4(),
          entityGuid: groupGuid,
          type: "remove-member",
          data: { memberId: localMemberGuid },
          timestamp: group.updated_at ?? new Date().toISOString(),
          userId: MOCK_SYNC_USER_ID,
          syncLevel: SyncLevel.EXTERNAL,
        });
        currentMemberIds.delete(localMemberGuid);
      }
    }

    const refreshed = await entityStore.getEntity(groupGuid);
    if (refreshed && refreshed.modified.type === EntityType.Group) {
      const updatedGroup: GroupDoc = {
        ...(refreshed.modified as GroupDoc),
        membershipRecords,
      };
      await entityStore.saveEntity(updatedGroup, updatedGroup);
    }
  }

  private async pullEnrollments(since?: string): Promise<{
    pulled: number;
    failed: number;
    skipped: number;
    errors: SyncError[];
    maxUpdatedAt?: string;
  }> {
    const client = this.client!;
    const entityStore = this.eventApplierService.getEntityStore();

    let offset = 0;
    let pulled = 0;
    let failed = 0;
    let skipped = 0;
    let maxUpdatedAt: string | undefined;
    const errors: SyncError[] = [];

    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await client.listEnrollments({
        updatedSince: since,
        limit: DEFAULT_PAGE_SIZE,
        offset,
      });

      if (!response || !Array.isArray(response.items)) {
        break;
      }
      if (response.items.length === 0) {
        break;
      }

      for (const enrollment of response.items) {
        if (!enrollment || !enrollment.uuid) {
          skipped++;
          continue;
        }

        try {
          const existing = await entityStore.getEntityByExternalId(enrollment.uuid);
          const beneficiary = await entityStore.getEntityByExternalId(
            enrollment.beneficiary_uuid,
          );
          const formSubmission = enrollmentToFormSubmission(
            enrollment,
            beneficiary?.guid,
            existing?.guid,
          );

          if (!formSubmission) {
            skipped++;
            continue;
          }

          await this.eventApplierService.submitForm(formSubmission);

          // Ensure externalId and identifiers are stored on the RecordDoc
          const identifierRecords = toIdentifierRecords(enrollment.identifiers);
          await this.attachEntityMetadata(formSubmission.entityGuid, {
            externalId: enrollment.uuid,
            ...(identifierRecords.length > 0 ? { identifiers: identifierRecords } : {}),
          });

          pulled++;
          if (enrollment.updated_at && (!maxUpdatedAt || enrollment.updated_at > maxUpdatedAt)) {
            maxUpdatedAt = enrollment.updated_at;
          }
        } catch (error) {
          failed++;
          errors.push(this.toSyncError(error, "PULL_ENROLLMENT_FAILED"));
        }
      }

      if (response.next_offset === null || response.next_offset === undefined) {
        break;
      }
      if (response.items.length < DEFAULT_PAGE_SIZE) {
        break;
      }
      offset = response.next_offset;
    }

    return { pulled, failed, skipped, errors, maxUpdatedAt };
  }

  /**
   * Attach metadata (`externalId`, `identifiers`) onto a pulled entity while
   * keeping `initial` aligned with `modified` when the entity has no local
   * divergence, so the push stale-filter still recognizes it as already synced.
   */
  private async attachEntityMetadata(
    entityGuid: string,
    patch: { externalId?: string; identifiers?: IdentifierRecord[] },
  ): Promise<void> {
    const entityStore = this.eventApplierService.getEntityStore();
    const pair = await entityStore.getEntity(entityGuid);
    if (!pair) return;

    const updatedModified: EntityDoc = {
      ...pair.modified,
      ...(patch.externalId ? { externalId: patch.externalId } : {}),
      ...(patch.identifiers ? { identifiers: patch.identifiers } : {}),
    };

    const wasSynced =
      pair.initial !== null && pair.initial.version === pair.modified.version;
    const updatedInitial = wasSynced ? updatedModified : pair.initial;
    await entityStore.saveEntity(updatedInitial, updatedModified);
  }

  // ==================== Push ====================

  async push(_entities: EntityPushPayload[]): Promise<SyncResult> {
    const startTime = Date.now();

    if (!this.client || !this.config) {
      return this.notInitializedResult(startTime);
    }

    const entityStore = this.eventApplierService.getEntityStore();
    const lastPush = await this.eventStore.getLastPushExternalSyncTimestamp();
    const allModified: EntityPair[] = lastPush
      ? await entityStore.getModifiedEntitiesSince(lastPush)
      : await entityStore.getAllEntities();

    // Exclude entities whose only change was an external pull (initial.version
    // === modified.version with an externalId already attached).
    const toSync = allModified.filter((pair) => {
      if (
        pair.modified.externalId &&
        pair.initial &&
        pair.initial.version === pair.modified.version
      ) {
        return false;
      }
      return true;
    });

    // Order: Individuals -> Groups -> Enrollment Records so externalIds exist
    // for group memberships and enrollment beneficiaries.
    const orderRank = (type: EntityType): number => {
      if (type === EntityType.Individual) return 0;
      if (type === EntityType.Group) return 1;
      return 2;
    };
    toSync.sort((a, b) => orderRank(a.modified.type) - orderRank(b.modified.type));

    let pushed = 0;
    let failed = 0;
    let skipped = 0;
    const errors: SyncError[] = [];

    for (const pair of toSync) {
      try {
        const result = await this.pushEntity(pair);
        if (result === "pushed") {
          pushed++;
        } else if (result === "skipped") {
          skipped++;
        }
      } catch (error) {
        failed++;
        errors.push(this.toSyncError(error, "PUSH_FAILED", pair.modified.guid));
      }
    }

    if (failed === 0) {
      await this.eventStore.setLastPushExternalSyncTimestamp(new Date().toISOString());
    }

    return {
      success: failed === 0,
      pushed,
      pulled: 0,
      failed,
      skipped,
      errors,
      duration: Date.now() - startTime,
    };
  }

  private async pushEntity(
    pair: EntityPair,
  ): Promise<"pushed" | "skipped"> {
    const entity = pair.modified;
    const externalId = entity.externalId ?? (entity.data?.externalId as string | undefined);

    if (entity.type === EntityType.Individual) {
      return this.pushIndividual(entity, externalId);
    }

    if (entity.type === EntityType.Group) {
      return this.pushGroup(entity as GroupDoc, externalId);
    }

    if (
      entity.type === EntityType.Record &&
      entity.data?.entityName === "enrollment"
    ) {
      return this.pushEnrollment(entity as RecordDoc, externalId);
    }

    log.warn({ type: entity.type, guid: entity.guid }, "Unsupported entity type, skipping");
    return "skipped";
  }

  private async pushIndividual(
    entity: EntityDoc,
    externalId?: string,
  ): Promise<"pushed" | "skipped"> {
    const client = this.client!;

    if (externalId) {
      let current;
      try {
        current = await client.getPerson(externalId);
      } catch (error) {
        if (error instanceof NotFoundError) {
          log.warn({ externalId, guid: entity.guid }, "Person not found remotely, re-creating");
          return this.createIndividualAndSaveId(entity);
        }
        throw error;
      }

      const ifMatch = current?.updated_at;
      if (!ifMatch) {
        log.warn({ externalId }, "Missing updated_at on fetched person, skipping PATCH");
        return "skipped";
      }

      const patch = individualToPersonUpdate(entity);
      try {
        await client.updatePerson(externalId, patch, ifMatch);
      } catch (error) {
        if (error instanceof PreconditionFailedError) {
          log.warn({ externalId, guid: entity.guid }, "Push skipped: If-Match precondition failed");
          return "skipped";
        }
        if (error instanceof ConflictError) {
          log.warn(
            { guid: entity.guid },
            "Person push skipped: remote reported 409 Conflict on update",
          );
          return "skipped";
        }
        throw error;
      }

      await this.syncPersonSubResources(externalId, entity, current.identifiers);
      await this.markSyncedSafe(entity.guid);
      return "pushed";
    }

    return this.createIndividualAndSaveId(entity);
  }

  private async createIndividualAndSaveId(
    entity: EntityDoc,
  ): Promise<"pushed" | "skipped"> {
    const config = this.config!;
    const client = this.client!;

    const payload = individualToPersonCreate(
      entity,
      config.identifierScheme,
      config.dcIdentifierType,
    );
    let created;
    try {
      created = await client.createPerson(payload);
    } catch (error) {
      if (error instanceof ConflictError) {
        log.warn(
          { guid: entity.guid },
          "Person push skipped: remote reported 409 Conflict on create",
        );
        return "skipped";
      }
      throw error;
    }

    if (created?.uuid) {
      await this.saveExternalIdToEntity(entity.guid, created.uuid);
      await this.syncPersonSubResources(created.uuid, entity, created.identifiers);
    }
    return "pushed";
  }

  private async syncPersonSubResources(
    personExternalId: string,
    entity: EntityDoc,
    remoteIdentifiers?: Identifier[],
  ): Promise<void> {
    const config = this.config!;
    const client = this.client!;

    // Push missing non-system_id identifiers
    if (remoteIdentifiers) {
      const existingKeys = new Set(
        remoteIdentifiers.map(
          (i) => `${i.identifier_scheme_id}|${i.identifier_type}|${i.identifier_value}`,
        ),
      );
      const localIds = buildPushIdentifiers(
        entity,
        config.identifierScheme,
        config.dcIdentifierType,
      );
      for (const id of localIds) {
        const key = `${id.identifier_scheme_id}|${id.identifier_type}|${id.identifier_value}`;
        if (!existingKeys.has(key)) {
          try {
            await client.addIdentifier(personExternalId, id);
          } catch (error) {
            if (!(error instanceof ConflictError)) {
              throw error;
            }
          }
        }
      }
    }

    // Push identity_documents if present
    const docs = entity.data?.identity_documents;
    if (Array.isArray(docs)) {
      for (const doc of docs as IdentityDocument[]) {
        if (!doc || !doc.document_type || !doc.identifier?.identifier_type || !doc.identifier?.identifier_value) {
          continue;
        }
        try {
          await client.addIdentityDocument(personExternalId, doc);
        } catch (error) {
          if (!(error instanceof ConflictError)) {
            throw error;
          }
        }
      }
    }
  }

  private async markSyncedSafe(entityGuid: string): Promise<void> {
    const entityStore = this.eventApplierService.getEntityStore();
    if (typeof entityStore.markEntityAsSynced === "function") {
      await entityStore.markEntityAsSynced(entityGuid);
    }
  }

  private async pushGroup(
    entity: GroupDoc,
    externalId?: string,
  ): Promise<"pushed" | "skipped"> {
    const client = this.client!;

    if (externalId) {
      let current: Group;
      try {
        current = await client.getGroup(externalId);
      } catch (error) {
        if (error instanceof NotFoundError) {
          log.warn({ externalId, guid: entity.guid }, "Group not found remotely, re-creating");
          return this.createGroupAndSaveId(entity);
        }
        throw error;
      }

      const ifMatch = current?.updated_at;
      if (!ifMatch) {
        log.warn({ externalId }, "Missing updated_at on fetched group, skipping PATCH");
        return "skipped";
      }

      const patch = groupToGroupUpdate(entity);
      try {
        await client.updateGroup(externalId, patch, ifMatch);
      } catch (error) {
        if (error instanceof PreconditionFailedError) {
          log.warn({ externalId, guid: entity.guid }, "Group push skipped: If-Match precondition failed");
          return "skipped";
        }
        if (error instanceof ConflictError) {
          log.warn(
            { guid: entity.guid },
            "Group push skipped: remote reported 409 Conflict on update",
          );
          return "skipped";
        }
        throw error;
      }

      await this.reconcilePushedGroupMemberships(externalId, entity, current.memberships ?? []);
      await this.markSyncedSafe(entity.guid);
      return "pushed";
    }

    return this.createGroupAndSaveId(entity);
  }

  private async createGroupAndSaveId(
    entity: GroupDoc,
  ): Promise<"pushed" | "skipped"> {
    const config = this.config!;
    const client = this.client!;

    const payload = groupToGroupCreate(
      entity,
      config.identifierScheme,
      config.dcIdentifierType,
    );
    let created: Group;
    try {
      created = await client.createGroup(payload);
    } catch (error) {
      if (error instanceof ConflictError) {
        log.warn(
          { guid: entity.guid },
          "Group push skipped: remote reported 409 Conflict on create",
        );
        return "skipped";
      }
      throw error;
    }

    if (created?.uuid) {
      await this.saveExternalIdToEntity(entity.guid, created.uuid);
      await this.reconcilePushedGroupMemberships(created.uuid, entity, created.memberships ?? []);
    }
    return "pushed";
  }

  private async reconcilePushedGroupMemberships(
    groupExternalId: string,
    group: GroupDoc,
    remoteMemberships: Membership[],
  ): Promise<void> {
    const client = this.client!;
    const entityStore = this.eventApplierService.getEntityStore();

    const localMemberIds = Array.isArray(group.memberIds) ? group.memberIds : [];
    const localMemberExternalIds = new Set<string>();

    for (const memberGuid of localMemberIds) {
      const memberPair = await entityStore.getEntity(memberGuid);
      const memberExtId =
        memberPair?.modified.externalId ??
        (memberPair?.modified.data?.externalId as string | undefined);
      if (memberExtId) {
        localMemberExternalIds.add(memberExtId);
      }
    }

    const remoteActiveExternalIds = new Set<string>(
      remoteMemberships
        .filter((m) => !!m.person_uuid && !m.ended_at && !m.end_date)
        .map((m) => m.person_uuid as string),
    );

    // Add local members missing remotely
    for (const personExtId of localMemberExternalIds) {
      if (!remoteActiveExternalIds.has(personExtId)) {
        try {
          await client.addMember(groupExternalId, personExtId);
        } catch (error) {
          if (!(error instanceof ConflictError)) {
            throw error;
          }
        }
      }
    }

    // Remove remote members no longer present locally
    for (const personExtId of remoteActiveExternalIds) {
      if (!localMemberExternalIds.has(personExtId)) {
        try {
          await client.removeMember(groupExternalId, personExtId);
        } catch (error) {
          if (!(error instanceof NotFoundError)) {
            throw error;
          }
        }
      }
    }
  }

  private async pushEnrollment(
    entity: RecordDoc,
    externalId?: string,
  ): Promise<"pushed" | "skipped"> {
    const client = this.client!;

    if (externalId) {
      let ifMatch: string | undefined;
      try {
        const current = await client.getEnrollment(externalId);
        ifMatch = current?.updated_at;
      } catch (error) {
        if (error instanceof NotFoundError) {
          return this.createEnrollmentAndSaveId(entity);
        }
        throw error;
      }

      if (!ifMatch) {
        return "skipped";
      }

      const patch = recordToEnrollmentUpdate(entity);
      try {
        await client.updateEnrollment(externalId, patch, ifMatch);
        await this.markSyncedSafe(entity.guid);
        return "pushed";
      } catch (error) {
        if (error instanceof PreconditionFailedError || error instanceof ConflictError) {
          return "skipped";
        }
        throw error;
      }
    }

    return this.createEnrollmentAndSaveId(entity);
  }

  private async createEnrollmentAndSaveId(
    entity: RecordDoc,
  ): Promise<"pushed" | "skipped"> {
    const config = this.config!;
    const client = this.client!;
    const entityStore = this.eventApplierService.getEntityStore();

    let beneficiaryUuid = entity.data?.beneficiary_uuid as string | undefined;
    let beneficiaryType = entity.data?.beneficiary_type as "person" | "group" | undefined;

    const parentGuid = entity.parentEntityGuid ?? (entity.data?.parentId as string | undefined);
    if (parentGuid && (!beneficiaryUuid || !beneficiaryType)) {
      const parentPair = await entityStore.getEntity(parentGuid);
      if (parentPair) {
        beneficiaryUuid =
          beneficiaryUuid ??
          parentPair.modified.externalId ??
          (parentPair.modified.data?.externalId as string | undefined);
        beneficiaryType =
          beneficiaryType ??
          (parentPair.modified.type === EntityType.Group ? "group" : "person");
      }
    }

    if (!beneficiaryUuid || !beneficiaryType) {
      log.warn({ guid: entity.guid }, "Enrollment missing resolved beneficiary, skipping push");
      return "skipped";
    }

    const payload = recordToEnrollmentCreate(
      entity,
      beneficiaryUuid,
      beneficiaryType,
      config.identifierScheme,
      config.dcIdentifierType,
    );

    let created;
    try {
      created = await client.createEnrollment(payload);
    } catch (error) {
      if (error instanceof ConflictError) {
        return "skipped";
      }
      throw error;
    }

    if (created?.uuid) {
      await this.saveExternalIdToEntity(entity.guid, created.uuid);
    }
    return "pushed";
  }

  private async saveExternalIdToEntity(
    entityGuid: string,
    externalId: string,
  ): Promise<void> {
    const entityStore = this.eventApplierService.getEntityStore();

    let pair;
    try {
      pair = await entityStore.getEntity(entityGuid);
    } catch (error) {
      log.error(
        { entityGuid, err: error instanceof Error ? error.message : String(error) },
        "Failed to read entity while persisting external ID",
      );
      throw new Error(
        `Failed to persist externalId for entity ${entityGuid}: cannot read entity`,
      );
    }

    if (!pair) {
      log.warn({ entityGuid }, "Cannot save external ID: entity not found");
      throw new Error(
        `Failed to persist externalId for entity ${entityGuid}: entity not found`,
      );
    }

    const updated: EntityDoc = {
      ...pair.modified,
      externalId,
      data: {
        ...pair.modified.data,
        externalId,
      },
    };

    try {
      await entityStore.saveEntity(updated, updated);
    } catch (error) {
      log.error(
        { entityGuid, err: error instanceof Error ? error.message : String(error) },
        "Failed to save external ID to entity",
      );
      throw new Error(
        `Failed to persist externalId for entity ${entityGuid}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // ==================== Helpers ====================

  private notInitializedResult(startTime: number): SyncResult {
    return {
      success: false,
      pushed: 0,
      pulled: 0,
      failed: 0,
      skipped: 0,
      errors: [
        { code: "NOT_INITIALIZED", message: "Adapter not initialized", retryable: false },
      ],
      duration: Date.now() - startTime,
    };
  }

  private toSyncError(error: unknown, code: string, entityGuid?: string): SyncError {
    const message = error instanceof Error ? error.message : String(error);
    const retryable = this.isRetryable(error);
    return {
      ...(entityGuid ? { entityGuid } : {}),
      code,
      message,
      retryable,
    };
  }

  private isRetryable(error: unknown): boolean {
    if (error instanceof RetryableError) return true;
    if (error instanceof AuthError) return true;
    if (error instanceof ConflictError) return false;
    if (error instanceof PreconditionFailedError) return false;
    if (error instanceof NotFoundError) return false;
    if (error instanceof NonRetryableError) return false;
    return true;
  }
}

export default MockRegistrySyncAdapter;
