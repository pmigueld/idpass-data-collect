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
import type {
  AuditLogEntry,
  EffectiveScopeBody,
  EntityPair,
  EntityStorageAdapter,
  EntityType,
  EventStorageAdapter,
  FormSubmission,
  SearchCriteria,
  SyncLevel,
} from "@idpass/data-collect-core";

/**
 * In-memory storage for tests that run the real EventStoreImpl and EventApplierService.
 */
export class InMemoryEventStorageAdapter implements EventStorageAdapter {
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
 * In-memory storage for tests that run the real EntityStoreImpl.
 */
export class InMemoryEntityStorageAdapter implements EntityStorageAdapter {
  private map = new Map<string, EntityPair>();
  private duplicates: Array<{ entityGuid: string; duplicateGuid: string }> = [];

  async initialize(): Promise<void> {}
  async closeConnection(): Promise<void> {}
  /** Like the Postgres store, this drops a save that is older than the stored version. */
  async saveEntity(entityPair: EntityPair): Promise<void> {
    const stored = this.map.get(entityPair.guid);
    if (stored && stored.modified.version > entityPair.modified.version) return;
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
