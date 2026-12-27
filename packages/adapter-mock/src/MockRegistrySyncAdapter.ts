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
  EventApplierService,
  type AdapterDescriptor,
  type EntityDoc,
  type EntityPair,
  type EntityPushPayload,
  type EventStore,
  type ExternalSyncAdapterV2,
  type ExternalSyncState,
  type FormSubmission,
  type GroupDoc,
  type HealthCheckResult,
  type IdentifierRecord,
  type MembershipRecord,
  type RecordDoc,
  type SyncError,
  type SyncResult,
} from "@idpass/data-collect-core";
import { coversDocument, includesFields, isActive, sameIdentifier } from "./compare.js";
import { mockConfigSchema, safeDcIdentifierType, type MockConfig } from "./config.js";
import { readFeed, type FeedQuery } from "./feedReader.js";
import {
  AuthError,
  ConflictError,
  MockRegistryClient,
  NonRetryableError,
  NotFoundError,
  PreconditionFailedError,
  RetryableError,
} from "./MockRegistryClient.js";
import { personToFormSubmission } from "./pullTransformers/personToFormSubmission.js";
import { groupToFormSubmission } from "./pullTransformers/groupToFormSubmission.js";
import { enrollmentToFormSubmission } from "./pullTransformers/enrollmentToFormSubmission.js";
import {
  buildPushIdentifiers,
  individualToPersonCreate,
  individualToPersonUpdate,
  toPushDocuments,
} from "./pushTransformers/individualToPerson.js";
import { groupToGroupCreate, groupToGroupUpdate } from "./pushTransformers/groupToGroup.js";
import { recordToEnrollmentCreate, recordToEnrollmentUpdate } from "./pushTransformers/recordToEnrollment.js";
import { isNewer, withUtcZone } from "./timestamps.js";
import type { Enrollment, Group, Identifier, PaginatedResponse, Person } from "./types.js";

const log = createLogger("adapter-mock:v2");

/** Metadata key of the pull position, one registry timestamp per feed. */
const PULL_CURSORS_KEY = "mock-registry:pull-cursors";

/** Attempts at writing sync state onto an entity that other writers may be changing. */
const MAX_SAVE_ATTEMPTS = 5;

type Feed = "persons" | "groups" | "enrollments";
type PullCursors = Partial<Record<Feed, string>>;
type RemoteRecord = Person | Group | Enrollment;

/** How one kind of registry record maps to local entities. */
interface Resource<T extends RemoteRecord> {
  type: EntityType;
  get(uuid: string): Promise<T>;
  create(entity: EntityDoc): Promise<T>;
  update(uuid: string, patch: object, ifMatch: string): Promise<T>;
  /** Editable fields of an entity in the registry's own representation. */
  toPatch(entity: EntityDoc, current?: T): object;
  toSubmission(remote: T, entityGuid?: string): Promise<FormSubmission | null>;
  /** Write the records that hang off the parent. */
  pushChildren?(entity: EntityDoc, remote: T, errors: SyncError[]): Promise<ChildPush>;
  /** Whether the entity accounts for every child the registry holds. */
  coversChildren?(entity: EntityDoc, remote: T): Promise<boolean>;
}

interface ChildPush {
  written: boolean;
  /** Set when some children have to wait for a later sync. */
  waiting?: PushSkipped;
}

/** Ends one entity push with a known conflict or a pending dependency. */
class PushSkipped extends Error {
  /**
   * @param retry Whether the next sync should try again. The push watermark
   *   stays where it is until it does.
   */
  constructor(
    readonly code: string,
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = "PushSkipped";
  }
}

function toIdentifierRecords(identifiers: Identifier[], existing: IdentifierRecord[] = []): IdentifierRecord[] {
  return identifiers
    .filter((id) => !!id && id.identifier_type !== "system_id" && !!id.identifier_value)
    .map((id) => {
      const known = existing.find((rec) => rec.type === id.identifier_type && rec.value === id.identifier_value);
      return known ?? { type: id.identifier_type, value: id.identifier_value, expiryDate: null };
    });
}

function externalIdOf(entity: EntityDoc): string | undefined {
  return entity.externalId ?? (entity.data?.externalId as string | undefined);
}

/** Fields that link an entity to its registry record. */
function linkTo(uuid: string, entity: EntityDoc): Pick<EntityDoc, "externalId" | "data"> {
  return { externalId: uuid, data: { ...entity.data, externalId: uuid } };
}

/** Agreed members that the registry no longer has, other than those we may have removed ourselves. */
function droppedMembers(group: Group, sync?: ExternalSyncState): string[] {
  const active = new Set((group.memberships ?? []).filter(isActive).map((m) => m.person_uuid));
  return (sync?.members ?? []).filter(
    (personUuid) => !active.has(personUuid) && !sync?.removingMembers?.includes(personUuid),
  );
}

/** Whether the entity holds changes that the registry has not confirmed. */
function isDirty({ initial, modified }: EntityPair): boolean {
  if (!externalIdOf(modified)) return true;
  const synced = modified.externalSync ? modified.externalSync.version : initial?.version;
  return synced !== modified.version;
}

/**
 * Mock Registry V2 sync adapter.
 *
 * Implements `ExternalSyncAdapterV2` against the Python mock registry server
 * (`examples/mock-server`). Uses the same protocol the production adapters
 * follow (OAuth2 + REST + optimistic concurrency) so it works as a reference
 * implementation for new adapters.
 *
 * What the registry holds is tracked per entity in `EntityDoc.externalSync`.
 * The `initial`/`modified` pair cannot carry it, because core resets that pair
 * when a device edit reaches the server.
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
      managesPullCursor: true,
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
      const up =
        (result.status === "ok" || result.status === "healthy") &&
        result.db !== "error";
      if (!up) {
        return {
          healthy: false,
          latency: Date.now() - startTime,
          message: `Mock registry reports status=${result.status}${
            result.db ? `, db=${result.db}` : ""
          }`,
        };
      }
      // `/health` needs no credentials. One authenticated read is what shows
      // that this adapter can actually sign in.
      await this.client.listPersons({ limit: 1 });
      return {
        healthy: true,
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

  /**
   * Pull each feed from its own stored cursor.
   *
   * The feeds are read one after the other, so a single cursor taken from the
   * last one would step over a person saved while the enrollments were read.
   *
   * @param since Start time for a store that has no cursors yet.
   */
  async pull(since?: string): Promise<SyncResult> {
    const startTime = Date.now();

    if (!this.client || !this.config) {
      return this.notInitializedResult(startTime);
    }
    const client = this.client;

    const stored = await this.eventStore.getMetadataValue(PULL_CURSORS_KEY);
    const cursors: PullCursors = stored
      ? (JSON.parse(stored) as PullCursors)
      : { persons: since || undefined, groups: since || undefined, enrollments: since || undefined };
    const result: SyncResult = {
      success: false,
      pushed: 0,
      pulled: 0,
      failed: 0,
      skipped: 0,
      errors: [],
      duration: 0,
    };

    // Persons and groups come first so that the records pointing at them resolve
    // without an extra request.
    await this.pullFeed("persons", cursors, result, (query) => client.listPersons(query), this.persons);
    await this.pullFeed("groups", cursors, result, (query) => client.listGroups(query), this.groups);
    await this.pullFeed("enrollments", cursors, result, (query) => client.listEnrollments(query), this.enrollments);

    if (result.failed === 0) {
      // Reported position only. The next pull starts from the stored cursors.
      let latest: string | undefined;
      for (const cursor of Object.values(cursors)) {
        if (isNewer(cursor, latest)) latest = cursor;
      }
      if (latest && latest !== (await this.eventStore.getLastPullExternalSyncTimestamp())) {
        await this.eventStore.setLastPullExternalSyncTimestamp(latest);
      }
    }

    return { ...result, success: result.failed === 0, duration: Date.now() - startTime };
  }

  /**
   * Ingest one feed and store how far it got. The cursor stops before the first
   * record that failed, while later records are still ingested.
   */
  private async pullFeed<T extends RemoteRecord>(
    feed: Feed,
    cursors: PullCursors,
    result: SyncResult,
    list: (query: FeedQuery) => Promise<PaginatedResponse<T>>,
    resource: Resource<T>,
  ): Promise<void> {
    const code = `PULL_${feed.toUpperCase()}_FAILED`;
    const start = cursors[feed];
    // Records can share a modification time, so a time is done only once a later
    // one has been seen or the feed has ended.
    let done = start;
    let reached = start;
    let intact = true;

    try {
      for await (const remote of readFeed(list, start)) {
        if (!remote?.uuid) {
          result.skipped++;
          continue;
        }
        if (intact && isNewer(remote.updated_at, reached)) {
          done = reached;
          reached = withUtcZone(remote.updated_at);
        }
        try {
          if (await this.ingest(remote, resource)) {
            result.pulled++;
          } else {
            result.skipped++;
          }
        } catch (error) {
          intact = false;
          result.failed++;
          result.errors.push(this.toSyncError(error, code));
        }
      }
      if (intact) done = reached;
    } catch (error) {
      result.failed++;
      result.errors.push(this.toSyncError(error, code));
    }

    if (done !== start || (done && !(await this.eventStore.getMetadataValue(PULL_CURSORS_KEY)))) {
      cursors[feed] = done;
      await this.eventStore.setMetadataValue(PULL_CURSORS_KEY, JSON.stringify(cursors));
    }
  }

  /**
   * Bring one registry record into the entity store.
   *
   * Core decides between a local and a remote change by time. The cases where
   * the registry has nothing new are taken out first, because an event would
   * then replace local work that is still waiting to be pushed.
   *
   * @returns Whether the record held anything new.
   */
  private async ingest<T extends RemoteRecord>(remote: T, resource: Resource<T>): Promise<boolean> {
    const revision = remote.updated_at ? withUtcZone(remote.updated_at) : undefined;
    const local = await this.findLocal(remote, resource.type);
    const linked = !!local && !!externalIdOf(local.modified);
    const before = local?.modified.externalSync;

    if (local) {
      if (revision && before?.pulledRevision && !isNewer(revision, before.pulledRevision)) {
        return false;
      }
      if (isDirty(local)) {
        if (revision && before?.revision && !isNewer(revision, before.revision)) {
          return false;
        }
        // A record that names this entity but is not linked was created by a push
        // whose response got lost.
        const ourWrite = !linked || before?.pushing;
        if (ourWrite && (await this.coversRemote(local.modified, remote, resource))) {
          await this.updateEntity(local.guid, (entity) => ({
            ...linkTo(remote.uuid, entity),
            externalSync: { ...entity.externalSync, version: entity.externalSync?.version ?? 0, revision },
          }));
          return false;
        }
      }
    }

    const submission = await resource.toSubmission(remote, local?.guid);
    if (!submission) return false;

    let agreedMembers: string[] | undefined;
    let pendingMembership = false;
    const groupRemote = resource.type === EntityType.Group ? (remote as Group) : null;
    if (groupRemote && Array.isArray(groupRemote.memberships)) {
      const registryUuids = new Set(
        groupRemote.memberships.filter(isActive).map((m) => m.person_uuid).filter((id): id is string => !!id),
      );
      agreedMembers = [...registryUuids];
      if (local) {
        const localUuids = await this.localMemberUuids(local.modified as GroupDoc);
        const desired = await this.desiredMemberUuids(localUuids, groupRemote, local.modified);
        // The registry confirms only what it returned. A newer parent revision
        // cannot acknowledge a member write that has yet to reach the registry.
        pendingMembership = [...registryUuids].some((id) => !desired.has(id));
        const records = await this.toMembershipRecords({
          ...groupRemote,
          memberships: (groupRemote.memberships ?? []).filter((m) => m.person_uuid && desired.has(m.person_uuid)),
        });
        const listed = new Set((records ?? []).map((record) => record.individualGuid));
        const group = local.modified as GroupDoc;
        const localOnly: MembershipRecord[] = [];
        for (const individualGuid of group.memberIds ?? []) {
          if (listed.has(individualGuid)) continue;
          const member = (await this.eventApplierService.getEntityStore().getEntity(individualGuid))?.modified;
          if (member?.type !== EntityType.Individual) continue;
          const personUuid = externalIdOf(member);
          // A person without a registry ID has no entry in the three-way
          // comparison. Leave that reference to the normal event time rule.
          if (!personUuid || !desired.has(personUuid)) continue;
          pendingMembership = true;
          localOnly.push(group.membershipRecords?.find((record) => record.individualGuid === individualGuid && !record.endDate) ?? {
            individualGuid,
            membershipTypes: [],
            startDate: group.lastUpdated,
            endDate: null,
          });
        }
        submission.data.membershipRecords = [...(records ?? []), ...localOnly];
      }
    }

    if (local) {
      if (local.modified.data?._displayName !== undefined) {
        submission.data._displayName = submission.data.name;
      }
      if (!before) {
        // An entity from before this state was tracked. If it differs from the
        // registry, the two times decide which side is right.
        const current = linked && !isDirty(local) && (await this.coversRemote(local.modified, remote, resource));
        await this.updateEntity(local.guid, (entity) => ({
          externalSync: { version: current ? entity.version : 0 },
        }));
      }
    }

    await this.eventApplierService.submitForm(submission);
    const stored = await this.eventApplierService.getEntityStore().getEntity(submission.entityGuid);
    if (!stored) {
      throw new Error("Pulled record was not stored");
    }

    // Core moves the tracked version along when it applies the event, so a
    // version that lags behind means the local change won and is still pending.
    const applied = !local || stored.modified.externalSync?.version === stored.modified.version;
    await this.updateEntity(submission.entityGuid, (entity) => ({
      ...linkTo(remote.uuid, entity),
      ...(applied && remote.identifiers
        ? { identifiers: toIdentifierRecords(remote.identifiers, entity.identifiers) }
        : {}),
      externalSync: {
        version: pendingMembership ? 0 : applied ? stored.modified.version : (entity.externalSync?.version ?? 0),
        revision,
        pulledRevision: revision,
        ...(agreedMembers ? { members: agreedMembers, removingMembers: undefined, addingMembers: undefined } : {}),
      },
    }));
    return true;
  }

  /** The local entity for a registry record, by external ID or by the GUID we registered on it. */
  private async findLocal(remote: RemoteRecord, type: EntityType): Promise<EntityPair | null> {
    const entityStore = this.eventApplierService.getEntityStore();
    const linked = await entityStore.getEntityByExternalId(remote.uuid);
    if (linked) return linked;

    const dcIdentifierType = safeDcIdentifierType(this.config!.dcIdentifierType);
    for (const id of remote.identifiers ?? []) {
      if (id?.identifier_type !== dcIdentifierType) continue;
      const pair = await entityStore.getEntity(id.identifier_value);
      if (pair && pair.modified.type === type && !externalIdOf(pair.modified)) return pair;
    }
    return null;
  }

  /** Whether the registry record holds nothing that the entity does not. */
  private async coversRemote<T extends RemoteRecord>(
    entity: EntityDoc,
    remote: T,
    resource: Resource<T>,
  ): Promise<boolean> {
    return (
      (await this.matches(entity, remote, resource)) && ((await resource.coversChildren?.(entity, remote)) ?? true)
    );
  }

  /** Whether a PATCH with the entity's fields would leave the registry record unchanged. */
  private async matches<T extends RemoteRecord>(
    entity: EntityDoc,
    remote: T,
    resource: Resource<T>,
  ): Promise<boolean> {
    // The registry record takes the same path as the entity, so both sides are
    // compared in one representation.
    const submission = await resource.toSubmission({ ...remote, memberships: undefined });
    if (!submission) return false;
    const remotePatch = resource.toPatch({ ...entity, data: submission.data });
    return includesFields(remotePatch, resource.toPatch(entity, remote));
  }

  /** Local GUID of a registry record that another record points at, pulling it when it is unknown. */
  private async resolveGuid(uuid: string, kind: "person" | "group"): Promise<string | undefined> {
    const entityStore = this.eventApplierService.getEntityStore();
    const known = await entityStore.getEntityByExternalId(uuid);
    if (known) return known.guid;

    const found = await (kind === "group" ? this.pullOne(uuid, this.groups) : this.pullOne(uuid, this.persons));
    return found ? (await entityStore.getEntityByExternalId(uuid))?.guid : undefined;
  }

  private async pullOne<T extends RemoteRecord>(uuid: string, resource: Resource<T>): Promise<boolean> {
    const remote = await this.getOrNull(uuid, resource);
    if (!remote?.uuid) return false;
    await this.ingest(remote, resource);
    return true;
  }

  private async getOrNull<T extends RemoteRecord>(uuid: string, resource: Resource<T>): Promise<T | null> {
    try {
      return await resource.get(uuid);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  // ==================== Resources ====================

  private get persons(): Resource<Person> {
    const client = this.client!;
    const config = this.config!;
    return {
      type: EntityType.Individual,
      get: (uuid) => client.getPerson(uuid),
      create: (entity) =>
        client.createPerson(
          individualToPersonCreate(this.toCanonical(entity), config.identifierScheme, config.dcIdentifierType),
        ),
      update: (uuid, patch, ifMatch) => client.updatePerson(uuid, patch, ifMatch),
      toPatch: (entity) => individualToPersonUpdate(this.toCanonical(entity)),
      toSubmission: async (person, guid) => personToFormSubmission(person, guid, config.fieldMappings),
      pushChildren: (entity, person, errors) => this.pushPersonChildren(entity, person, errors),
    };
  }

  private get groups(): Resource<Group> {
    const client = this.client!;
    const config = this.config!;
    return {
      type: EntityType.Group,
      get: (uuid) => client.getGroup(uuid),
      create: (entity) =>
        client.createGroup(
          groupToGroupCreate(this.toCanonical(entity), config.identifierScheme, config.dcIdentifierType),
        ),
      update: (uuid, patch, ifMatch) => client.updateGroup(uuid, patch, ifMatch),
      toPatch: (entity) => groupToGroupUpdate(this.toCanonical(entity)),
      toSubmission: async (group, guid) => {
        const submission = groupToFormSubmission(group, guid, config.fieldMappings);
        const membershipRecords = await this.toMembershipRecords(group);
        if (submission && membershipRecords) {
          submission.data.membershipRecords = membershipRecords;
        }
        return submission;
      },
      pushChildren: (entity, group) => this.pushGroupMembers(entity as GroupDoc, group),
      coversChildren: async (entity, group) => {
        const memberIds = (entity as GroupDoc).memberIds ?? [];
        for (const { person_uuid } of (group.memberships ?? []).filter(isActive)) {
          const guid = person_uuid && (await this.resolveGuid(person_uuid, "person"));
          if (guid && !memberIds.includes(guid)) return false;
        }
        // Somebody else may have removed a member that this group still lists.
        const local = await this.localMemberUuids(entity as GroupDoc);
        const dropped = droppedMembers(group, entity.externalSync);
        return !dropped.some((personUuid) => local.has(personUuid));
      },
    };
  }

  private get enrollments(): Resource<Enrollment> {
    const client = this.client!;
    const config = this.config!;
    return {
      type: EntityType.Record,
      get: (uuid) => client.getEnrollment(uuid),
      create: async (entity) => {
        const beneficiary = await this.resolveBeneficiary(entity as RecordDoc);
        return client.createEnrollment(
          recordToEnrollmentCreate(
            entity,
            beneficiary.uuid,
            beneficiary.type,
            config.identifierScheme,
            config.dcIdentifierType,
          ),
        );
      },
      update: (uuid, patch, ifMatch) => client.updateEnrollment(uuid, patch, ifMatch),
      toPatch: (entity, current) => recordToEnrollmentUpdate(entity, current),
      toSubmission: async (enrollment, guid) =>
        enrollmentToFormSubmission(
          enrollment,
          await this.resolveGuid(enrollment.beneficiary_uuid, enrollment.beneficiary_type),
          guid,
        ),
    };
  }

  /**
   * Entity with the values of mapped fields moved back to their registry names.
   * Forms edit the mapped name, so it holds the newer value.
   */
  private toCanonical(entity: EntityDoc): EntityDoc {
    const data = { ...entity.data };
    for (const [canonicalKey, mappedKey] of Object.entries(this.config!.fieldMappings ?? {})) {
      if (data[mappedKey] !== undefined) data[canonicalKey] = data[mappedKey];
    }
    return { ...entity, data };
  }

  /**
   * Active members as local membership records. They travel inside the group's
   * own event, so a client gets a group and its members together whatever order
   * or page the other events arrive in.
   */
  private async toMembershipRecords(group: Group): Promise<MembershipRecord[] | undefined> {
    if (!Array.isArray(group.memberships)) return undefined;

    const records: MembershipRecord[] = [];
    for (const membership of group.memberships.filter(isActive)) {
      const guid = membership.person_uuid && (await this.resolveGuid(membership.person_uuid, "person"));
      if (!guid) continue;
      const start = membership.joined_at ?? membership.start_date ?? group.created_at ?? group.updated_at;
      records.push({
        individualGuid: guid,
        membershipTypes: membership.role ? [membership.role] : [],
        startDate: start ? withUtcZone(start) : new Date().toISOString(),
        endDate: null,
      });
    }
    return records;
  }

  // ==================== Push ====================

  async push(_entities: EntityPushPayload[]): Promise<SyncResult> {
    const startTime = Date.now();

    if (!this.client || !this.config) {
      return this.notInitializedResult(startTime);
    }

    const entityStore = this.eventApplierService.getEntityStore();
    // Rebuilds can leave unsettled entities older than the push watermark.
    // The acknowledged version, not the edit date, decides what needs sending.
    const candidates = await entityStore.getAllEntities();

    // Order: Individuals -> Groups -> Enrollment Records so externalIds exist
    // for group memberships and enrollment beneficiaries.
    const orderRank = (type: EntityType): number => {
      if (type === EntityType.Individual) return 0;
      if (type === EntityType.Group) return 1;
      return 2;
    };
    const toSync = candidates
      .filter(isDirty)
      .sort((a, b) => orderRank(a.modified.type) - orderRank(b.modified.type));

    let pushed = 0;
    let failed = 0;
    let skipped = 0;
    let retry = false;
    const errors: SyncError[] = [];

    for (const { modified } of toSync) {
      try {
        if (await this.pushEntity(modified, errors)) {
          pushed++;
        } else {
          skipped++;
        }
      } catch (error) {
        if (error instanceof PushSkipped) {
          if (error.code === "PUSH_CONFLICT") failed++;
          else skipped++;
          retry ||= error.retry;
          log.warn({ guid: modified.guid, code: error.code }, "Push incomplete");
          errors.push({
            entityGuid: modified.guid,
            code: error.code,
            message: error.message,
            retryable: error.retry,
          });
        } else {
          failed++;
          errors.push(this.toSyncError(error, "PUSH_FAILED", modified.guid));
        }
      }
    }

    if (failed === 0 && !retry) {
      // Taken from the start, so an edit saved while this push ran is still in
      // the next delta. The extra millisecond covers an edit in the same one.
      await this.eventStore.setLastPushExternalSyncTimestamp(new Date(startTime - 1).toISOString());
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

  private async pushEntity(entity: EntityDoc, errors: SyncError[]): Promise<boolean> {
    if (entity.type === EntityType.Individual) {
      return this.pushResource(entity, this.persons, errors);
    }
    if (entity.type === EntityType.Group) {
      return this.pushResource(entity, this.groups, errors);
    }
    if (entity.type === EntityType.Record && entity.data?.entityName === "enrollment") {
      return this.pushResource(entity, this.enrollments, errors);
    }

    log.warn({ type: entity.type, guid: entity.guid }, "Unsupported entity type, skipping");
    return false;
  }

  /**
   * Send one entity and everything that hangs off it.
   *
   * The entity counts as synced only after the last write, and only in the
   * version that was sent. Until then the external ID and revision are stored on
   * their own, so that a retry resumes and does not create a second record.
   *
   * @returns Whether the registry now holds the entity.
   */
  private async pushResource<T extends RemoteRecord>(
    candidate: EntityDoc,
    resource: Resource<T>,
    errors: SyncError[],
  ): Promise<boolean> {
    const { guid } = candidate;
    const externalId = externalIdOf(candidate);
    const current = externalId ? await this.getOrNull(externalId, resource) : null;

    if (current && !current.updated_at) {
      throw new PushSkipped("PUSH_NO_REVISION", "Registry record has no updated_at to match against", true);
    }
    if (current && candidate.externalSync?.revision && isNewer(current.updated_at, candidate.externalSync.revision)) {
      // Changed since the pull. Settle that by time before overwriting it.
      await this.ingest(current, resource);
      const settled = await this.eventApplierService.getEntityStore().getEntity(guid);
      if (!settled || !isDirty(settled)) return false;
    }

    const entity = await this.updateSync(guid, { pushing: true });

    let remote: T;
    if (externalId && current) {
      const saved = (await this.matches(entity, current, resource))
        ? current
        : await this.writeParent(guid, () =>
            resource.update(externalId, resource.toPatch(entity, current), current.updated_at),
          );
      await this.updateSync(guid, { revision: saved?.updated_at });
      remote = { ...current, ...saved, uuid: externalId };
    } else {
      try {
        remote = await this.writeParent(guid, () => resource.create(entity));
      } catch (error) {
        // A 409 on create is often the response to a create that did land.
        // Try again after the next pull has had a chance to link it.
        if (error instanceof PushSkipped && error.code === "PUSH_CONFLICT") {
          throw new PushSkipped(error.code, error.message, true);
        }
        throw error;
      }
      if (!remote?.uuid) {
        throw new RetryableError("Registry did not return an ID for the created record");
      }
      const revision = remote.updated_at ? withUtcZone(remote.updated_at) : undefined;
      await this.updateEntity(guid, (latest) => ({
        ...linkTo(remote.uuid, latest),
        externalSync: { version: 0, pushing: true, revision },
      }));
    }

    const children = await resource.pushChildren?.(entity, remote, errors);
    if (children?.written) {
      await this.adoptRevision(entity, remote.uuid, resource);
    }

    if (children?.waiting) {
      await this.updateSync(guid, { pushing: undefined });
      throw children.waiting;
    }

    await this.updateEntity(
      guid,
      (latest) => ({
        ...linkTo(remote.uuid, latest),
        externalSync: { ...latest.externalSync, version: entity.version, pushing: undefined },
      }),
      entity.version,
    );
    return true;
  }

  /**
   * Child writes move the parent's time. Adopt the new time, unless someone else
   * changed the parent as well, which the next pull then has to see.
   */
  private async adoptRevision<T extends RemoteRecord>(
    entity: EntityDoc,
    externalId: string,
    resource: Resource<T>,
  ): Promise<void> {
    let latest: T;
    try {
      latest = await resource.get(externalId);
    } catch (error) {
      // Everything is written already. The next pull reads the record again.
      const reason = error instanceof Error ? error.message : String(error);
      log.warn({ guid: entity.guid, reason }, "Could not read the record back after a push");
      return;
    }
    if (latest && (await this.coversRemote(entity, latest, resource))) {
      await this.updateSync(entity.guid, { revision: latest.updated_at });
    }
  }

  /** Create or update a parent record and sort out what a refusal means. */
  private async writeParent<T>(guid: string, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (!this.isRetryable(error)) {
        // Refused, so a newer registry record is not our own write.
        await this.updateSync(guid, { pushing: undefined });
      }
      if (error instanceof PreconditionFailedError) {
        throw new PushSkipped("PUSH_STALE", "Registry record changed during the push", true);
      }
      if (error instanceof ConflictError) {
        throw new PushSkipped("PUSH_CONFLICT", "Registry refused the record with 409 Conflict", false);
      }
      throw error;
    }
  }

  private async pushPersonChildren(entity: EntityDoc, person: Person, errors: SyncError[]): Promise<ChildPush> {
    const client = this.client!;
    const { identifierScheme, dcIdentifierType } = this.config!;
    let written = false;

    /** A 409 is fine only if the registry already holds the same thing for this person. */
    const write = async (send: () => Promise<unknown>, isStored: (latest: Person) => boolean) => {
      try {
        await send();
        written = true;
      } catch (error) {
        if (!(error instanceof ConflictError) || !isStored(await client.getPerson(person.uuid))) throw error;
      }
    };

    if (person.identifiers) {
      const stored = person.identifiers;
      for (const id of buildPushIdentifiers(entity, identifierScheme, dcIdentifierType)) {
        const isStored = (list: Identifier[] = []) => list.some((other) => sameIdentifier(other, id));
        if (isStored(stored)) continue;
        await write(
          () => client.addIdentifier(person.uuid, id),
          (latest) => isStored(latest?.identifiers),
        );
      }
    }

    const { documents, incomplete } = toPushDocuments(entity, identifierScheme);
    if (incomplete > 0) {
      errors.push({
        entityGuid: entity.guid,
        code: "PUSH_DOCUMENT_INCOMPLETE",
        message: `${incomplete} identity document(s) not sent: a type and an identifier are required`,
        retryable: false,
      });
    }
    for (const document of documents) {
      const isStored = (owner?: Person) =>
        (owner?.identity_documents ?? []).some(
          (other) => other.document_type === document.document_type && coversDocument(other, document),
        );
      if (isStored(person)) continue;
      await write(() => client.addIdentityDocument(person.uuid, document), isStored);
    }

    return { written };
  }

  /** Person UUIDs of the individuals currently listed on the group. */
  private async localMemberUuids(group: GroupDoc): Promise<Set<string>> {
    const entityStore = this.eventApplierService.getEntityStore();
    const local = new Set<string>();
    for (const memberGuid of group.memberIds ?? []) {
      const member = (await entityStore.getEntity(memberGuid))?.modified;
      if (!member || member.type !== EntityType.Individual) continue;
      const personUuid = externalIdOf(member);
      if (personUuid) local.add(personUuid);
    }
    return local;
  }

  /**
   * Membership both sides should hold: the local members, without those the
   * registry dropped and with those it added since both sides last agreed.
   */
  private async desiredMemberUuids(local: Set<string>, group: Group, entity: EntityDoc): Promise<Set<string>> {
    const sync = entity.externalSync;
    const desired = new Set(local);
    for (const personUuid of droppedMembers(group, sync)) desired.delete(personUuid);

    for (const { person_uuid, joined_at } of (group.memberships ?? []).filter(isActive)) {
      if (!person_uuid) continue;
      // Our removal may have landed without a response. A membership that began
      // after the last known revision is then a new one.
      const rejoined =
        !!sync?.removingMembers?.includes(person_uuid) &&
        !!joined_at &&
        !!sync.revision &&
        isNewer(joined_at, sync.revision);
      if (rejoined) {
        desired.add(person_uuid);
        continue;
      }
      if (local.has(person_uuid) || sync?.members?.includes(person_uuid)) continue;
      // Our addition may have landed without a response. Unless the membership
      // began after a device removed the member, it is not somebody else's.
      const ownAddition =
        !!sync?.addingMembers?.includes(person_uuid) &&
        (!joined_at || !isNewer(joined_at, (await this.removedAt(entity.guid, person_uuid)) ?? entity.lastUpdated));
      if (!ownAddition) desired.add(person_uuid);
    }
    return desired;
  }

  /**
   * When the last removal of a person from a group was applied here. A rebuild
   * logs its events again, so the first entry of each event counts. An event's
   * own timestamp would not do: a removal made offline can be older than an
   * addition we sent before it was uploaded.
   */
  private async removedAt(groupGuid: string, personUuid: string): Promise<string | undefined> {
    const guid = (await this.eventApplierService.getEntityStore().getEntityByExternalId(personUuid))?.guid;
    if (!guid) return undefined;

    const applied = new Map<string, string>();
    for (const entry of await this.eventStore.getAuditTrailByEntityGuid(groupGuid)) {
      if (entry.action !== "remove-member" || (entry.changes as { memberId?: string }).memberId !== guid) continue;
      const first = applied.get(entry.eventGuid);
      if (!first || isNewer(first, entry.timestamp)) applied.set(entry.eventGuid, entry.timestamp);
    }
    return [...applied.values()].reduce<string | undefined>(
      (last, at) => (!last || isNewer(at, last) ? at : last),
      undefined,
    );
  }

  private async pushGroupMembers(group: GroupDoc, remote: Group): Promise<ChildPush> {
    const client = this.client!;
    const entityStore = this.eventApplierService.getEntityStore();
    let written = false;
    let waiting = 0;

    const activeRemote = new Set(
      (remote.memberships ?? []).filter(isActive).map((m) => m.person_uuid).filter((id): id is string => !!id),
    );
    const local = new Set<string>();
    const agreed = group.externalSync?.members ?? [];
    const adding = group.externalSync?.addingMembers ?? [];
    const added: string[] = [];

    for (const memberGuid of group.memberIds ?? []) {
      const member = (await entityStore.getEntity(memberGuid))?.modified;
      // The registry has no nested groups.
      if (!member || member.type !== EntityType.Individual) continue;

      const personUuid = externalIdOf(member);
      if (!personUuid) {
        waiting++;
        continue;
      }
      local.add(personUuid);
      if (activeRemote.has(personUuid)) continue;

      // Noted before sending, so that the member is still known as ours if the
      // response gets lost.
      const unconfirmed = adding.filter((id) => !added.includes(id));
      await this.updateSync(group.guid, { addingMembers: [...new Set([...unconfirmed, personUuid])] });
      const role = group.membershipRecords?.find((record) => record.individualGuid === memberGuid)?.membershipTypes[0];
      try {
        await (role ? client.addMember(remote.uuid, personUuid, role) : client.addMember(remote.uuid, personUuid));
        written = true;
      } catch (error) {
        const isMember = async () =>
          ((await client.getGroup(remote.uuid))?.memberships ?? []).some(
            (m) => m.person_uuid === personUuid && isActive(m),
          );
        if (!(error instanceof ConflictError) || !(await isMember())) throw error;
      }
      // Agreed from here on, so that a later removal in the registry is noticed
      // even if this push breaks off.
      activeRemote.add(personUuid);
      added.push(personUuid);
      await this.updateSync(group.guid, {
        members: [...new Set([...agreed, ...added])],
        removingMembers: group.externalSync?.removingMembers?.filter((id) => !added.includes(id)),
        addingMembers: adding.filter((id) => !added.includes(id)),
      });
    }

    // Remove only a member both sides had agreed on or that we sent ourselves.
    // Anyone else on the registry is a new member, not someone this group dropped.
    const removing = [...new Set([...agreed, ...adding])].filter(
      (personUuid) => activeRemote.has(personUuid) && !local.has(personUuid),
    );
    if (removing.length > 0) await this.updateSync(group.guid, { removingMembers: removing });
    for (const personUuid of removing) {
      try {
        await client.removeMember(remote.uuid, personUuid);
        written = true;
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    const confirmed = [...local].filter((personUuid) => activeRemote.has(personUuid));
    await this.updateSync(group.guid, { members: confirmed, removingMembers: undefined, addingMembers: undefined });

    if (waiting === 0) return { written };
    const message = `${waiting} member(s) are not in the registry yet`;
    return { written, waiting: new PushSkipped("PUSH_WAITING_FOR_MEMBERS", message, true) };
  }

  /**
   * Beneficiary of a new enrollment, always read from an entity in this tenant's
   * store. A beneficiary sent by a device is only used to look that entity up.
   */
  private async resolveBeneficiary(entity: RecordDoc): Promise<{ uuid: string; type: "person" | "group" }> {
    const entityStore = this.eventApplierService.getEntityStore();
    const data = entity.data ?? {};
    const parentGuid: string | undefined = entity.parentEntityGuid ?? data.parentId ?? data.parentGuid;
    let parent: EntityPair | null = null;
    if (parentGuid) {
      parent = await entityStore.getEntity(parentGuid);
    } else if (data.beneficiary_uuid) {
      parent = await entityStore.getEntityByExternalId(data.beneficiary_uuid);
    }

    const uuid = parent && externalIdOf(parent.modified);
    if (uuid && parent?.modified.type === EntityType.Individual) return { uuid, type: "person" };
    if (uuid && parent?.modified.type === EntityType.Group) return { uuid, type: "group" };
    throw new PushSkipped("PUSH_WAITING_FOR_BENEFICIARY", "The enrollment's beneficiary is not in the registry yet", true);
  }

  // ==================== Sync state ====================

  private async updateSync(entityGuid: string, patch: Partial<ExternalSyncState>): Promise<EntityDoc> {
    return this.updateEntity(entityGuid, (entity, synced) => ({
      externalSync: {
        version: synced ? entity.version : 0,
        ...entity.externalSync,
        ...patch,
        ...(patch.revision ? { revision: withUtcZone(patch.revision) } : {}),
      },
    }));
  }

  /**
   * Change sync fields on the stored entity and leave its content alone.
   *
   * There is no compare-and-set in the store, and Postgres drops a save that is
   * older than the stored version. The entity is therefore read back, and the
   * change is applied again if an edit got in between.
   *
   * @param acknowledged Version that is now settled with the registry. The
   *   baseline moves to it unless the entity has changed since.
   */
  private async updateEntity(
    entityGuid: string,
    change: (entity: EntityDoc, synced: boolean) => Partial<EntityDoc>,
    acknowledged?: number,
  ): Promise<EntityDoc> {
    const entityStore = this.eventApplierService.getEntityStore();
    let reason = "entity kept changing";

    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
      try {
        const pair = await entityStore.getEntity(entityGuid);
        if (!pair) {
          reason = "entity not found";
          break;
        }
        const { initial, modified } = pair;
        const synced = initial?.version === modified.version;
        const updated: EntityDoc = { ...modified, ...change(modified, synced && !isDirty(pair)) };
        await entityStore.saveEntity(synced || modified.version === acknowledged ? updated : initial, updated);

        const saved = await entityStore.getEntity(entityGuid);
        if (saved?.modified.version === modified.version) return updated;
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
        break;
      }
    }
    log.error({ entityGuid, reason }, "Failed to save sync state to entity");
    throw new Error(`Failed to persist externalId and sync state for entity ${entityGuid}: ${reason}`);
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
