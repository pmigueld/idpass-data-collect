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

import { Router } from "express";
import { jsonBody } from "../middlewares/jsonBody";
import { Pool } from "pg";
import {
  ExternalSyncCredentials,
  SyncProgress,
  resolveTimeWindowFloor,
  validateEventScope,
  type EntityScopeRef,
  type FormSubmission,
  type SubmitFormOptions,
} from "@idpass/data-collect-core";
import { summarizeCRs } from "@idpass/adapter-openspp";
import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import { AuthenticatedRequest, authenticateJWT, createDynamicAuthMiddleware, getAuthorizedConfigId, validateTenantAccess } from "../middlewares/authentication";
import { verifyRoleFromDatabase } from "../middlewares/rbac";
import { asyncHandler } from "../middlewares/errorHandlers";
import { createScopeContextMiddleware, type ScopeAwareRequest } from "../middlewares/scopeContext";
import { AppInstanceStore, Role, UserStore } from "../types";
import { createLogger } from "../utils/logger";
import { processTransactionalBatch } from "../utils/transactionalEdm";
import { stripServerManagedEventFields } from "../utils/eventSanitize";
import { FORM_VERSION_MAX_LENGTH } from "../utils/entityFormVersions";
import { createIpRateLimiter, RATE_LIMITS } from "../middlewares/rateLimit";
import { SyncEventStore } from "../stores/SyncEventStore";
import { SyncJobRegistry } from "../stores/SyncJobRegistry";
import { SyncTelemetryStore } from "../stores/SyncTelemetryStore";

const log = createLogger("syncRoute");

/**
 * Cap on the number of area ids accepted from the `?areaIds=` query hint on
 * `/pull`. Each area id triggers a separate `searchEntities` call, so an
 * unbounded list lets a client amplify a single HTTP request into N parallel
 * Postgres queries (DoS). 64 is well above any realistic admin scope.
 */
const QUERY_AREA_ID_LIMIT = 64;

/**
 * Validate the client-supplied X-Device-Id header. Returns the value if it
 * looks like a UUID-shaped identifier, null otherwise. Telemetry must not be
 * recorded for malformed values — clients can otherwise inflate the audit
 * tables with unbounded unique device ids.
 */
function readDeviceIdHeader(req: { header(name: string): string | undefined }): string | null {
  const raw = req.header("X-Device-Id");
  if (!raw || raw.length > 64) return null;
  return /^[A-Za-z0-9_-]+$/.test(raw) ? raw : null;
}

/**
 * On scoped tenants, the X-Device-Id header is mandatory so
 * pre-upgrade clients fail loud rather than silently bypassing scope-aware
 * telemetry. A tenant is "scoped" when its effective scope constrains areaIds
 * or entityTypes; time-window-only is treated as unscoped (enforcement
 * deferred). Returns `{ ok: true }` if the request may proceed, otherwise a
 * ready-to-send 400 response body.
 */
function requireDeviceIdIfScoped(
  req: ScopeAwareRequest,
):
  | { ok: true }
  | { ok: false; status: 400; body: { status: "error"; code: "DEVICE_ID_REQUIRED"; message: string } } {
  const eff = req.scope!.effective;
  const isBounded =
    eff.areaIds !== null || eff.entityTypes !== null || eff.timeWindow !== null;
  if (!isBounded) return { ok: true };
  if (readDeviceIdHeader(req) !== null) return { ok: true };
  return {
    ok: false,
    status: 400,
    body: {
      status: "error",
      code: "DEVICE_ID_REQUIRED",
      message: "X-Device-Id header is required for scoped tenants. Upgrade your client.",
    },
  };
}

const SyncPushPayloadSchema = z.object({
  events: z.array(z.object({
    guid: z.string().uuid(),
    // entityGuid accepts any non-empty string because loadEntityData creates
    // entities with human-readable IDs (e.g. "hh-001") rather than UUIDs.
    entityGuid: z.string().min(1),
    type: z.string(),
    data: z.record(z.string(), z.unknown()),
    timestamp: z.string().datetime(),
    userId: z.string(),
    syncLevel: z.number(),
    schemaVersion: z.number().optional(),
    // Null and "" mean "no version": the entity then keeps the version it already has.
    formVersion: z.string().max(FORM_VERSION_MAX_LENGTH).nullish().transform((version) => version || undefined),
  })),
  configId: z.string().optional(),
});

const AuditLogPushSchema = z.object({
  auditLogs: z.array(z.object({
    guid: z.string(),
    timestamp: z.string(),
    userId: z.string().optional(),
    action: z.string(),
    eventGuid: z.string(),
    entityGuid: z.string(),
    changes: z.record(z.string(), z.unknown()),
    signature: z.string(),
  })),
  configId: z.string().optional(),
});

const ExternalSyncCredentialsSchema = z.object({
  configId: z.string().optional(),
  credentials: z.object({
    username: z.string().min(1, "Username is required"),
    password: z.string().min(1, "Password is required"),
  }).optional(),
});

export function createSyncRouter(
  appInstanceStore: AppInstanceStore,
  userStore: UserStore,
  postgresUrl?: string,
  telemetryStore?: SyncTelemetryStore,
): Router {
  const router = Router();
  const syncLimiter = createIpRateLimiter(RATE_LIMITS.sync);

  // Create a shared pool for transactional batch processing, reused across requests
  const txPool = postgresUrl ? new Pool({ connectionString: postgresUrl }) : null;
  const syncEventStore = postgresUrl ? new SyncEventStore(new Pool({ connectionString: postgresUrl })) : null;
  const syncJobRegistry = new SyncJobRegistry();

  async function executeSyncJob(
    jobId: string,
    resolvedConfigId: string,
  ): Promise<void> {
    if (!syncEventStore) return;

    const job = syncJobRegistry.getByJobId(jobId);
    const credentials = job?.credentials;

    try {
      await syncEventStore.markJobStarted(jobId);

      let lastProgressWrite = 0;
      let lastPhase = '';
      const onProgress = async (progress: SyncProgress) => {
        const now = Date.now();
        const phaseChanged = progress.phase !== lastPhase;
        if (!phaseChanged && now - lastProgressWrite < 1000) return;
        lastProgressWrite = now;
        lastPhase = progress.phase;
        await syncEventStore.updateJobProgress(jobId, {
          phase: progress.phase,
          pushed: progress.pushed,
          pulled: progress.pulled,
          failed: progress.failed,
          skipped: progress.skipped,
        });
      };

      // The program can have been saved since the request, which replaces its instance.
      const appInstance = await appInstanceStore.getAppInstance(resolvedConfigId);
      if (!appInstance) {
        throw new Error("App instance not found");
      }
      const result = await appInstance.edm.syncWithExternalSystem(
        credentials as ExternalSyncCredentials | undefined,
        { onProgress, signal: job?.abortController.signal },
      );

      if (result) {
        const status = result.success
          ? "success"
          : (result.pushed > 0 || result.pulled > 0)
            ? "partial"
            : "failed";
        await syncEventStore.completeJob(jobId, {
          status,
          phase: "completed",
          pushed: result.pushed,
          pulled: result.pulled,
          failed: result.failed,
          skipped: result.skipped,
          durationMs: result.duration,
          errors: result.errors.length > 0
            ? result.errors.map((e) => ({ entityGuid: e.entityGuid, code: e.code, message: e.message }))
            : null,
        });
      }
    } catch (error) {
      const isAbort = error instanceof Error && error.name === "AbortError";
      const message = error instanceof Error ? error.message : String(error);

      if (syncEventStore) {
        // Read last known progress from DB (written by onProgress callbacks)
        const lastProgress = await syncEventStore.getByJobId(jobId);
        const hasProgress = (lastProgress?.pushed ?? 0) > 0 || (lastProgress?.pulled ?? 0) > 0;

        await syncEventStore.completeJob(jobId, {
          status: isAbort ? "failed" : hasProgress ? "partial" : "failed",
          phase: isAbort ? "cancelled" : "failed",
          pushed: lastProgress?.pushed ?? 0,
          pulled: lastProgress?.pulled ?? 0,
          failed: lastProgress?.failed ?? 0,
          skipped: lastProgress?.skipped ?? 0,
          durationMs: lastProgress?.startedAt
            ? Date.now() - new Date(lastProgress.startedAt).getTime()
            : 0,
          errors: isAbort ? null : [{ code: "SYNC_ERROR", message }],
          errorMessage: message,
        });
      }

      if (!isAbort) {
        log.error({ err: error }, "Failed to sync with external system");
      }
    } finally {
      syncJobRegistry.remove(jobId);
    }
  }

  // Apply increased body parser limit only to sync routes that handle biometric data
  // This prevents DoS attacks on other endpoints while allowing large biometric payloads
  router.use(jsonBody({ limit: "50mb" }));

  router.get(
    "/pull",
    syncLimiter,
    createDynamicAuthMiddleware(appInstanceStore),
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    (req, res, next) => {
      if (!req.query.configId) {
        res.status(400).json({ status: "error", message: "configId is required" });
        return;
      }
      next();
    },
    createScopeContextMiddleware(appInstanceStore),
    asyncHandler(async (req, res) => {
      // get param timestamp
      const configId = getAuthorizedConfigId(req);
      const { since, areaIds } = req.query;
      const sinceValue = (since as string) || new Date(0).toISOString();

      // check if duplicates exist
      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ status: "error", message: "App instance not found" });
      }
      const deviceCheck = requireDeviceIdIfScoped(req as ScopeAwareRequest);
      if (!deviceCheck.ok) {
        return res.status(deviceCheck.status).json(deviceCheck.body);
      }
      const edm = appInstance.edm;

      // Duplicates are advisory — they must not block sync. Include a warning
      // so the admin UI can surface it, but always deliver events.
      const duplicates = await edm.getPotentialDuplicates();
      const warnings: string[] = [];
      if (duplicates.length > 0) {
        warnings.push("Unresolved potential duplicates exist. Please review them on the admin page.");
      }

      const scope = (req as ScopeAwareRequest).scope!.effective;
      const queryAreaIdHintRaw = typeof areaIds === "string" && areaIds.length > 0
        ? areaIds.split(",").map((a) => a.trim()).filter(Boolean)
        : null;
      // Dedup + cap to prevent DoS amplification via unbounded ?areaIds=A1,A1,A1,…
      // — each id fans out to a searchEntities call below.
      const queryAreaIdHint = queryAreaIdHintRaw
        ? Array.from(new Set(queryAreaIdHintRaw)).slice(0, QUERY_AREA_ID_LIMIT)
        : null;

      // Effective area filter = scope.areaIds (server-authoritative) ∩ queryAreaIdHint
      let effectiveAreaIds: string[] | null = scope.areaIds;
      if (queryAreaIdHint) {
        if (effectiveAreaIds === null) {
          effectiveAreaIds = queryAreaIdHint;
        } else {
          const tenantSet = new Set(effectiveAreaIds);
          effectiveAreaIds = queryAreaIdHint.filter((a) => tenantSet.has(a));
        }
      }
      const hasAreaFilter = effectiveAreaIds !== null;
      const hasTypeFilter = scope.entityTypes !== null;
      const hasTimeFilter = scope.timeWindow !== null;
      const shouldFilter = hasAreaFilter || hasTypeFilter || hasTimeFilter;
      const floorDate = hasTimeFilter ? resolveTimeWindowFloor(scope.timeWindow) : null;
      const floorIso = floorDate ? floorDate.toISOString() : null;
      const floorMs = floorDate ? floorDate.getTime() : null;

      // Use larger pages when scope filtering to reduce empty-page round-trips
      const pageSize = shouldFilter ? 100 : 10;
      const result = await edm.getEventsSincePagination(sinceValue, pageSize);
      const rawLastEvent = result.events.length > 0 ? result.events[result.events.length - 1] : null;
      const rawTailCursor = rawLastEvent ? `${rawLastEvent.timestamp}|${rawLastEvent.guid}` : null;
      let syncCursor: string | null = null;

      // Apply server-side scope filtering across all active dimensions
      // (areaIds, entityTypes, timeWindow).
      if (shouldFilter) {
        if (
          (hasAreaFilter && effectiveAreaIds!.length === 0) ||
          (hasTypeFilter && scope.entityTypes!.length === 0) ||
          (hasTimeFilter && floorDate === null)
        ) {
          // Disjoint between server scope and query hint, empty type set, or
          // malformed timeWindow — fail closed, deliver nothing, never widen.
          result.events = [];
          result.nextCursor = null;
        } else {
          const scopeFilter = {
            areaIds: effectiveAreaIds,
            entityTypes: scope.entityTypes,
            createdAfter: floorIso,
          };
          const allowedEntityGuids = await edm.getEntityGuidsByScope(scopeFilter);

          // A `delete-entity` event targets an entity whose projection row is
          // already gone (cascadeDeleteEntity removes it). Resolve those
          // unmatched GUIDs from retained event history so deletions are not
          // silently dropped after the first sync.
          const unresolvedEntityGuids = Array.from(
            new Set(
              result.events
                .map((event) => event.entityGuid)
                .filter((guid) => !allowedEntityGuids.has(guid)),
            ),
          );
          if (unresolvedEntityGuids.length > 0) {
            const historicalGuids = await edm.getDeletedEntityGuidsByScope(
              scopeFilter,
              unresolvedEntityGuids,
            );
            for (const guid of historicalGuids) {
              allowedEntityGuids.add(guid);
            }
          }

          result.events = result.events.filter((event) => {
            if (!allowedEntityGuids.has(event.entityGuid)) return false;
            if (floorMs !== null) {
              const eventMs = Date.parse(event.timestamp);
              if (Number.isNaN(eventMs) || eventMs < floorMs) return false;
            }
            return true;
          });

          // Preserve `result.nextCursor` from the raw page:
          // - When the raw page had fewer than `pageSize` events, `nextCursor`
          //   is already `null` (end of stream); do NOT overwrite it with a
          //   non-null cursor or the client will make an extra empty round-trip.
          // - Expose `syncCursor` (the raw page's tail cursor) so the client
          //   advances `lastRemoteSyncTimestamp` past trailing out-of-scope
          //   events on Cycle 2.
          syncCursor = rawTailCursor;
        }
      }

      const deviceId = readDeviceIdHeader(req);
      if (telemetryStore && deviceId) {
        const userId = String((req as AuthenticatedRequest).user?.id ?? "");
        void telemetryStore
          .recordPull({
            tenantId: configId,
            userId,
            deviceId,
            eventCount: result.events.length,
            scopeHash: (req as ScopeAwareRequest).scope?.hash ?? null,
          })
          .catch((err) => {
            log.warn({ err, deviceId, tenantId: configId }, "Failed to record pull telemetry; ignoring");
          });
      }

      const scopeBody = {
        areaIds: scope.areaIds,
        entityTypes: scope.entityTypes,
        timeWindow: scope.timeWindow,
        hash: (req as ScopeAwareRequest).scope!.hash,
      };
      res.setHeader("X-Sync-Scope-Hash", scopeBody.hash);
      const responseBody: Record<string, unknown> = warnings.length > 0
        ? { ...result, ...(syncCursor ? { syncCursor } : {}), warnings, scope: scopeBody }
        : { ...result, ...(syncCursor ? { syncCursor } : {}), scope: scopeBody };
      res.json(responseBody);
    }),
  );

  router.get(
    "/pull/callback",
    syncLimiter,
    createDynamicAuthMiddleware(appInstanceStore),
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const configId = getAuthorizedConfigId(req);
      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ status: "error", message: "App instance not found" });
      }
      // TODO: support async pull
      // this will be used as a callback endpoint for external systems to push data back to our system
      res.json({ status: "not implemented" });
    }),
  );

  router.post(
    "/push",
    syncLimiter,
    createDynamicAuthMiddleware(appInstanceStore),
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    createScopeContextMiddleware(appInstanceStore),
    asyncHandler(async (req, res) => {
      const parseResult = SyncPushPayloadSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({ status: "error", message: "Invalid payload", errors: parseResult.error.issues });
      }
      const { events } = parseResult.data;

      const tenantId = getAuthorizedConfigId(req);
      const appInstance = await appInstanceStore.getAppInstance(tenantId);
      if (!appInstance) {
        return res.status(404).json({ status: "error", message: "App instance not found" });
      }
      const deviceCheck = requireDeviceIdIfScoped(req as ScopeAwareRequest);
      if (!deviceCheck.ok) {
        return res.status(deviceCheck.status).json(deviceCheck.body);
      }

      // Sort the FULL parsed list by timestamp so applied events preserve
      // submission order. Validation/partition below preserves this order.
      const sorted = events
        .slice()
        .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
      // Strip client-asserted server-managed identifier fields (externalId,
      // identifierType) before applying. These select the external record a
      // later push PATCHes and must come only from a trusted external pull —
      // never from a client. Findings: H11, H30, H10/H22.
      const allEvents: FormSubmission[] = sorted.map((event) =>
        stripServerManagedEventFields({ ...event, syncLevel: 1 }),
      );
      if (allEvents.some((event, index) => event.data !== sorted[index].data && !Object.keys(event.data).length)) {
        return res.status(400).json({ status: "error", message: "Form submission has no data" });
      }

      // ---------------------------------------------------------------
      // Per-event scope validation (Phase 3)
      // ---------------------------------------------------------------
      const scope = (req as ScopeAwareRequest).scope!.effective;
      const isBounded =
        scope.areaIds !== null || scope.entityTypes !== null || scope.timeWindow !== null;
      const now = new Date();

      type ScopeRejection = {
        guid: string;
        entityGuid: string;
        type: string;
        reason: "out_of_scope" | "unknown_entity";
      };

      let acceptedEvents: FormSubmission[] = allEvents;
      const rejected: ScopeRejection[] = [];

      if (isBounded) {
        // Build a lookup map for events that need entity resolution: anything
        // that is NOT a create-individual / create-group event. The validator
        // resolves create-* events purely from the payload.
        const isCreateIndividualOrGroup = (t: string) =>
          (t.startsWith("create-") && (t.endsWith("-individual") || t.endsWith("-group")));
        const guidsToLookup = Array.from(
          new Set(allEvents.filter((e) => !isCreateIndividualOrGroup(e.type)).map((e) => e.entityGuid)),
        );

        const lookupResults = await Promise.all(
          guidsToLookup.map(async (guid): Promise<[string, EntityScopeRef | undefined]> => {
            try {
              const pair = await appInstance.edm.getEntity(guid);
              const areaIdRaw = (pair.modified.data as Record<string, unknown> | undefined)?.area_id;
              const areaId = typeof areaIdRaw === "string" ? areaIdRaw : null;
              const createdAt = scope.timeWindow !== null
                ? (await appInstance.edm.getEntityCreatedAt(guid)) ??
                  pair.initial?.lastUpdated ??
                  pair.modified.lastUpdated ??
                  null
                : null;
              return [guid, { type: pair.modified.type, areaId, createdAt } as EntityScopeRef];
            } catch {
              // getEntity throws ENTITY_NOT_FOUND for unknown ids — surface as
              // "no ref" so the validator returns unknown_entity (unless an
              // in-batch create later seeds the same entityGuid below).
              return [guid, undefined];
            }
          }),
        );
        const lookupMap = new Map<string, EntityScopeRef | undefined>();
        // Only insert successful DB lookups; leaving guids absent from the map
        // (instead of mapped to `undefined`) lets the in-batch seeding below
        // fill them via `!lookupMap.has(...)`. DB state remains authoritative
        // because we insert DB entries first and the seeding step is a
        // no-op for any guid already present.
        for (const [guid, ref] of lookupResults) {
          if (ref !== undefined) lookupMap.set(guid, ref);
        }

        // Seed synthetic refs from in-batch create-individual / create-group
        // events so a later update-* targeting the same entityGuid resolves
        // through the lookup. DB prefetch wins over in-batch synthetic refs
        // (DB state is authoritative); only fill where the map has no entry.
        // Even if the create itself will be rejected by scope, we still seed
        // the ref so subsequent updates surface the SAME reason
        // (out_of_scope) rather than the spurious "unknown_entity" — this
        // gives clients a consistent error surface across the batch.
        for (const evt of allEvents) {
          if (isCreateIndividualOrGroup(evt.type) && !lookupMap.has(evt.entityGuid)) {
            const areaIdRaw = (evt.data as Record<string, unknown> | undefined)?.area_id;
            const areaId = typeof areaIdRaw === "string" ? areaIdRaw : null;
            const type: EntityScopeRef["type"] = evt.type.endsWith("-individual") ? "individual" : "group";
            lookupMap.set(evt.entityGuid, { type, areaId, createdAt: evt.timestamp });
          }
        }
        const lookup = (guid: string): EntityScopeRef | undefined => lookupMap.get(guid);

        const accepted: FormSubmission[] = [];
        for (const evt of allEvents) {
          const result = validateEventScope(evt, scope, lookup, now);
          if (result.ok) {
            accepted.push(evt);
          } else {
            rejected.push({ guid: evt.guid, entityGuid: evt.entityGuid, type: evt.type, reason: result.reason });
          }
        }
        acceptedEvents = accepted;
      }

      // Member sub-write scope guard (follow-up to the envelope-scope check). The envelope
      // check above validates each event's OWN entityGuid against scope, but a
      // group event's `data.members[]` sub-writes are applied to DIFFERENT
      // entities. A bounded field worker could pass the envelope check on an
      // in-scope group yet smuggle an out-of-scope PRE-EXISTING entity GUID
      // into members[], overwriting that victim and attaching it to their
      // group. Thread the caller's scope into the apply path as an async
      // predicate so createOrUpdateGroup rejects any such member. Brand-new
      // member GUIDs (not resolving to an existing entity) stay allowed.
      // Unbounded/admin callers get no options → member writes stay
      // unrestricted, preserving legacy sync behaviour.
      const memberScopeOptions: SubmitFormOptions | undefined = isBounded
        ? {
            isMemberGuidAuthorized: async (memberGuid: string): Promise<boolean> => {
              let ref: EntityScopeRef | undefined;
              try {
                const pair = await appInstance.edm.getEntity(memberGuid);
                const areaIdRaw = (pair.modified.data as Record<string, unknown> | undefined)?.area_id;
                const areaId = typeof areaIdRaw === "string" ? areaIdRaw : null;
                const createdAt = scope.timeWindow !== null
                  ? (await appInstance.edm.getEntityCreatedAt(memberGuid)) ??
                    pair.initial?.lastUpdated ??
                    pair.modified.lastUpdated ??
                    null
                  : null;
                ref = { type: pair.modified.type as EntityScopeRef["type"], areaId, createdAt };
              } catch {
                // Not a pre-existing entity — brand-new member, always allowed.
                return true;
              }
              // Reuse the pure /push validator: treat the member as a
              // non-create event targeting its own entity so its stored
              // area + type are checked against the caller's scope.
              return validateEventScope(
                { type: "member-write", entityGuid: memberGuid, data: {} },
                scope,
                () => ref,
                now,
              ).ok;
            },
          }
        : undefined;

      const recordPushTelemetry = (eventCount: number) => {
        const deviceId = readDeviceIdHeader(req);
        if (telemetryStore && deviceId) {
          const userId = String((req as AuthenticatedRequest).user?.id ?? "");
          void telemetryStore
            .recordPush({
              tenantId,
              userId,
              deviceId,
              eventCount,
              scopeHash: (req as ScopeAwareRequest).scope?.hash ?? null,
            })
            .catch((err) => {
              log.warn({ err, deviceId, tenantId }, "Failed to record push telemetry; ignoring");
            });
        }
      };

      // All-rejected: never call submit. Emit 422 with rejected list.
      if (acceptedEvents.length === 0 && rejected.length > 0) {
        return res.status(422).json({
          status: "error",
          message: "All events rejected by scope policy",
          applied: 0,
          failed: rejected,
          errors: [],
        });
      }

      // Helper to combine submit-failed entries with scope-rejected entries.
      // Submit-failed entries keep their existing shape (the FormSubmission for
      // the fallback path; the {index, eventGuid, error} shape for the
      // transactional path) and additionally carry a `reason: "submit_failed"`
      // tag where it's straightforward to add — this is additive and does not
      // remove or rename any pre-existing field.

      if (txPool) {
        // Transactional path: all accepted events succeed or none are applied
        const result = await processTransactionalBatch(txPool, tenantId, acceptedEvents, memberScopeOptions);
        if (!result.success) {
          const failedWithReason = result.failed.map((f) => ({ ...f, reason: "submit_failed" as const }));
          return res.status(422).json({
            status: "error",
            message: "Batch push failed; no events were applied",
            applied: result.applied,
            failed: [...failedWithReason, ...rejected],
          });
        }
        recordPushTelemetry(result.applied);
        const status = rejected.length > 0 ? 207 : 200;
        return res.status(status).json({
          status: rejected.length > 0 ? "partial" : "success",
          applied: result.applied,
          failed: [...result.failed, ...rejected],
          errors: [],
        });
      }

      // Fallback for environments without a direct postgres URL (e.g., tests
      // that don't pass the URL through). Uses the non-transactional path.
      try {
        const result = await appInstance.edm.submitFormBatch(acceptedEvents, memberScopeOptions);
        recordPushTelemetry(result.applied);
        const failedWithReason = result.failed.map((f) => ({ ...f, reason: "submit_failed" as const }));
        const status = rejected.length > 0 ? 207 : 200;
        res.status(status).json({
          status: rejected.length > 0 ? "partial" : "success",
          applied: result.applied,
          failed: [...failedWithReason, ...rejected],
          errors: result.errors,
        });
      } catch (error) {
        log.error({ err: error }, "Batch push failed");
        const message = error instanceof Error ? error.message : String(error);
        res.status(422).json({
          status: "error",
          message: "Batch push failed; no events were applied",
          failed: rejected,
          errors: [message],
        });
      }
    }),
  );

  router.post(
    "/push/audit-logs",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const parseResult = AuditLogPushSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({ status: "error", message: "Invalid audit log payload", errors: parseResult.error.issues });
      }
      const { auditLogs } = parseResult.data;

      const appInstance = await appInstanceStore.getAppInstance(getAuthorizedConfigId(req));
      if (!appInstance) {
        return res.status(404).json({ status: "error", message: "App instance not found" });
      }
      const edm = appInstance.edm;

      try {
        await edm.saveAuditLogs(auditLogs.map((entry) => ({ ...entry, userId: (req as AuthenticatedRequest).user?.id })));
      } catch (error) {
        log.error({ err: error }, "Failed to save audit logs");
        const message = error instanceof Error ? error.message : String(error);
        return res.status(500).json({ status: "error", message: "Failed to save audit logs", details: message });
      }

      res.json({ status: "success" });
    }),
  );

  router.get(
    "/pull/audit-logs",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      // get param timestamp
      const configId = getAuthorizedConfigId(req);
      const { since } = req.query;

      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ status: "error", message: "App instance not found" });
      }
      const edm = appInstance.edm;
      const auditLogs = await edm.getAuditLogsSince(since as string);
      res.json(auditLogs);
    }),
  );

  router.get(
    "/status",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      if (!req.query.configId) {
        return res.status(400).json({ status: "error", message: "configId query parameter is required" });
      }
      const configId = getAuthorizedConfigId(req);

      let isSyncing = false;
      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (appInstance) {
        // After a save, the running job belongs to the replaced instance.
        isSyncing = appInstance.edm.isExternalSyncing() || !!syncJobRegistry.getByConfigId(configId);
      }

      const lastEvent = syncEventStore ? await syncEventStore.getLastByConfigId(configId) : null;

      // Check for active job
      let activeJob = syncEventStore ? await syncEventStore.getActiveJobByConfigId(configId) : null;

      // Orphan detection: DB says in-progress but no in-memory job exists (server restart)
      if (activeJob && activeJob.jobId && !syncJobRegistry.getByJobId(activeJob.jobId)) {
        await syncEventStore!.completeJob(activeJob.jobId, {
          status: "failed",
          phase: "failed",
          pushed: activeJob.pushed,
          pulled: activeJob.pulled,
          failed: activeJob.failed,
          skipped: activeJob.skipped,
          durationMs: 0,
          errors: [{ code: "SERVER_RESTART", message: "Server restarted during sync" }],
          errorMessage: "Server restarted during sync",
        });
        activeJob = null;
        isSyncing = false;
      }

      const crSummary = appInstance?.eventStore
        ? await summarizeCRs(appInstance.eventStore)
        : null;
      const changeRequests = crSummary
        ? {
            pending: crSummary.pending,
            inFlight: crSummary.inFlight,
            revisionNeeded: crSummary.revisionNeeded,
          }
        : { pending: 0, inFlight: 0, revisionNeeded: 0 };

      res.json({ isSyncing, lastEvent, activeJob, changeRequests });
    }),
  );

  router.get(
    "/events",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      if (!req.query.configId) {
        return res.status(400).json({ status: "error", message: "configId query parameter is required" });
      }
      const configId = getAuthorizedConfigId(req);

      const events = syncEventStore ? await syncEventStore.getByConfigId(configId, 20) : [];

      res.json({ events });
    }),
  );

  router.post(
    "/external",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const parseResult = ExternalSyncCredentialsSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({ status: "error", message: "Invalid external sync payload", errors: parseResult.error.issues });
      }
      const { credentials } = parseResult.data;
      const resolvedConfigId = getAuthorizedConfigId(req);

      // Check if a sync is already in progress for this config
      if (syncJobRegistry.getByConfigId(resolvedConfigId)) {
        return res.status(409).json({ status: "error", message: "A sync is already in progress for this configuration." });
      }

      const appInstance = await appInstanceStore.getAppInstance(resolvedConfigId);
      if (!appInstance) {
        return res.status(404).json({ status: "error", message: "App instance not found" });
      }

      if (!syncEventStore) {
        return res.status(503).json({ status: "error", message: "Sync event store not available" });
      }

      const jobId = uuidv4();
      const triggeredBy = (req as AuthenticatedRequest).user?.email || "unknown";

      // Insert pending job record
      await syncEventStore.insertJob({
        configId: resolvedConfigId,
        status: "pending" as "success" | "partial" | "failed",
        pushed: 0,
        pulled: 0,
        failed: 0,
        skipped: 0,
        durationMs: 0,
        errors: null,
        triggeredBy,
        jobId,
      });

      // Register job in memory (holds AbortController and credentials)
      syncJobRegistry.register(jobId, resolvedConfigId, credentials as ExternalSyncCredentials | undefined);

      // Fire and forget — do NOT await
      executeSyncJob(jobId, resolvedConfigId);

      res.status(202).json({ jobId, status: "pending" });
    }),
  );

  router.get(
    "/external/:jobId",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    asyncHandler(async (req, res) => {
      const { jobId } = req.params;
      if (!syncEventStore) {
        return res.status(503).json({ status: "error", message: "Sync event store not available" });
      }

      const job = await syncEventStore.getByJobId(jobId);
      if (!job) {
        return res.status(404).json({ status: "error", message: "Sync job not found" });
      }

      const user = (req as AuthenticatedRequest).user;
      if (user.role !== Role.ADMIN && !(user.tenantIds ?? []).includes(job.configId)) {
        return res.status(403).json({ error: "Forbidden: No access to this tenant" });
      }

      res.json(job);
    }),
  );

  router.post(
    "/external/:jobId/cancel",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    asyncHandler(async (req, res) => {
      const { jobId } = req.params;

      // The program comes from the stored job. Without the job record the program
      // cannot be checked, so the cancel is refused.
      if (!syncEventStore) {
        return res.status(503).json({ status: "error", message: "Sync event store not available" });
      }
      const job = await syncEventStore.getByJobId(jobId);
      if (!job) {
        return res.status(404).json({ status: "error", message: "Sync job not found" });
      }
      const user = (req as AuthenticatedRequest).user;
      if (user.role !== Role.ADMIN && !(user.tenantIds ?? []).includes(job.configId)) {
        return res.status(403).json({ error: "Forbidden: No access to this tenant" });
      }

      const cancelled = syncJobRegistry.cancel(jobId);
      if (!cancelled) {
        return res.status(404).json({ status: "error", message: "No active sync job found with that ID" });
      }

      res.json({ status: "cancelling" });
    }),
  );

  router.post(
    "/external/:jobId/retry",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    asyncHandler(async (req, res) => {
      if (!syncEventStore) {
        return res.status(503).json({ status: "error", message: "Sync event store not available" });
      }

      const { jobId } = req.params;
      const originalJob = await syncEventStore.getByJobId(jobId);
      if (!originalJob) {
        return res.status(404).json({ status: "error", message: "Original sync job not found" });
      }

      // The program comes from the stored job, so access is checked against that job.
      const resolvedConfigId = originalJob.configId;
      const user = (req as AuthenticatedRequest).user;
      if (user.role !== Role.ADMIN && !(user.tenantIds ?? []).includes(resolvedConfigId)) {
        return res.status(403).json({ error: "Forbidden: No access to this tenant" });
      }

      if (syncJobRegistry.getByConfigId(resolvedConfigId)) {
        return res.status(409).json({ status: "error", message: "A sync is already in progress for this configuration." });
      }

      const appInstance = await appInstanceStore.getAppInstance(resolvedConfigId);
      if (!appInstance) {
        return res.status(404).json({ status: "error", message: "App instance not found" });
      }

      const newJobId = uuidv4();
      const triggeredBy = (req as AuthenticatedRequest).user?.email || "unknown";

      await syncEventStore.insertJob({
        configId: resolvedConfigId,
        status: "pending" as "success" | "partial" | "failed",
        pushed: 0,
        pulled: 0,
        failed: 0,
        skipped: 0,
        durationMs: 0,
        errors: null,
        triggeredBy,
        jobId: newJobId,
      });

      syncJobRegistry.register(newJobId, resolvedConfigId);

      executeSyncJob(newJobId, resolvedConfigId);

      res.status(202).json({ jobId: newJobId, status: "pending" });
    }),
  );

  return router;
}
