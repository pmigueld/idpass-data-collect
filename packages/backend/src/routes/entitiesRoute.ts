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
import { GroupDoc } from "@idpass/data-collect-core";
import { getCR, listAllCRs, type CRRecord } from "@idpass/adapter-openspp";
import { authenticateJWT, getAuthorizedConfigId, validateTenantAccess } from "../middlewares/authentication";
import { asyncHandler } from "../middlewares/errorHandlers";
import { verifyRoleFromDatabase } from "../middlewares/rbac";
import { AppInstanceStore, UserStore } from "../types";

type PublicCRRecord = Pick<
  CRRecord,
  "reference" | "status" | "submittedAt" | "lastPolledAt" | "rejectionReason" | "appliedDate" | "approvedDate"
>;

function toPublicCR(record: CRRecord | null): PublicCRRecord | null {
  if (!record) return null;
  const pub: PublicCRRecord = {
    reference: record.reference,
    status: record.status,
  };
  if (record.submittedAt !== undefined) pub.submittedAt = record.submittedAt;
  if (record.lastPolledAt !== undefined) pub.lastPolledAt = record.lastPolledAt;
  if (record.rejectionReason !== undefined) pub.rejectionReason = record.rejectionReason;
  if (record.appliedDate !== undefined) pub.appliedDate = record.appliedDate;
  if (record.approvedDate !== undefined) pub.approvedDate = record.approvedDate;
  return pub;
}

export function createEntitiesRouter(appInstanceStore: AppInstanceStore, userStore: UserStore): Router {
  const router = Router();

  router.get(
    "/count",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const configId = getAuthorizedConfigId(req);
      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ error: "Tenant not found", configId });
      }
      const entities = await appInstance.edm.getAllEntities();
      res.json({ count: entities?.length || 0 });
    }),
  );

  router.get(
    "/count-by-form",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const configId = getAuthorizedConfigId(req);
      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ error: "Tenant not found", configId });
      }
      const entities = await appInstance.edm.getAllEntities();

      // Group entities by entityName from their data
      // Entities without entityName are grouped under "Unknown" to ensure all entities are counted
      const counts: Record<string, number> = {};
      entities?.forEach((pair) => {
        const entityName = pair.modified.data?.entityName || "Unknown";
        counts[entityName] = (counts[entityName] || 0) + 1;
      });

      res.json(counts);
    }),
  );

  router.get(
    "/",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const configId = getAuthorizedConfigId(req);
      const { limit = "100" } = req.query;
      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ error: "Tenant not found", configId });
      }
      const entities = await appInstance.edm.getAllEntities();

      const crByEntityGuid = new Map<string, CRRecord>();
      if (appInstance.eventStore) {
        const allCRs = await listAllCRs(appInstance.eventStore);
        for (const cr of allCRs) {
          if (cr.discriminator === "") {
            crByEntityGuid.set(cr.entityGuid, cr.record);
          }
        }
      }

      // Sort by lastUpdated descending (most recent first) and limit results
      const limitNum = Math.min(parseInt(limit as string, 10) || 100, 1000);
      const entityList =
        entities
          ?.map((pair) => ({
            guid: pair.modified.guid,
            id: pair.modified.id,
            name: pair.modified.data?._displayName || pair.modified.data?.name || pair.modified.name,
            entityName: pair.modified.data?.entityName,
            type: pair.modified.type,
            data: pair.modified.data,
            memberIds: pair.modified.type === "group" ? ((pair.modified as GroupDoc).memberIds ?? []) : undefined,
            formVersion: pair.modified.formVersion,
            lastUpdated: pair.modified.lastUpdated,
            changeRequest: toPublicCR(crByEntityGuid.get(pair.modified.guid) ?? null),
          }))
          .sort((a, b) => new Date(b.lastUpdated).getTime() - new Date(a.lastUpdated).getTime())
          .slice(0, limitNum) || [];

      res.json(entityList);
    }),
  );

  router.post(
    "/search",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const configId = getAuthorizedConfigId(req);
      const { criteria = [], limit = 50 } = req.body;
      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ error: "Tenant not found", configId });
      }

      // Validate criteria: max 10 items
      if (!Array.isArray(criteria) || criteria.length > 10) {
        return res.status(400).json({ error: "Invalid criteria: must be an array with at most 10 items" });
      }

      // Validate string values in criteria: max 200 chars
      for (const criterion of criteria) {
        for (const value of Object.values(criterion)) {
          if (typeof value === "string" && value.length > 200) {
            return res.status(400).json({ error: "Invalid criteria: string values must be at most 200 characters" });
          }
          if (typeof value === "object" && value !== null) {
            for (const inner of Object.values(value as Record<string, unknown>)) {
              if (typeof inner === "string" && inner.length > 200) {
                return res
                  .status(400)
                  .json({ error: "Invalid criteria: string values must be at most 200 characters" });
              }
            }
          }
        }
      }

      const limitNum = Math.min(Math.max(parseInt(String(limit), 10) || 50, 1), 500);
      const results = await appInstance.edm.searchEntities(criteria);

      const entityList = results
        .map((pair) => ({
          guid: pair.modified.guid,
          id: pair.modified.id,
          name: pair.modified.data?._displayName || pair.modified.data?.name || pair.modified.name,
          entityName: pair.modified.data?.entityName,
          type: pair.modified.type,
          data: pair.modified.data,
          memberIds: pair.modified.type === "group" ? ((pair.modified as GroupDoc).memberIds ?? []) : undefined,
          formVersion: pair.modified.formVersion,
          lastUpdated: pair.modified.lastUpdated,
        }))
        .slice(0, limitNum);

      res.json(entityList);
    }),
  );

  router.get(
    "/:guid/members",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const configId = getAuthorizedConfigId(req);
      const { guid } = req.params;
      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ error: "Tenant not found", configId });
      }

      try {
        const members = await appInstance.edm.getMembers(guid);
        const memberList = members.map((pair) => ({
          guid: pair.modified.guid,
          id: pair.modified.id,
          name: pair.modified.data?._displayName || pair.modified.data?.name || pair.modified.name,
          entityName: pair.modified.data?.entityName,
          type: pair.modified.type,
          data: pair.modified.data,
          formVersion: pair.modified.formVersion,
          lastUpdated: pair.modified.lastUpdated,
        }));
        res.json(memberList);
      } catch (error: unknown) {
        const errorCode = (error as { code?: string })?.code;
        if (errorCode === "INVALID_GROUP") {
          return res.status(404).json({ error: "Entity not found or is not a group", guid });
        }
        throw error;
      }
    }),
  );

  router.get(
    "/:guid",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const configId = getAuthorizedConfigId(req);
      const { guid } = req.params;

      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ error: "Tenant not found", configId });
      }

      try {
        const entityPair = await appInstance.edm.getEntity(guid);
        const entity = entityPair.modified;
        const changeRequest = appInstance.eventStore
          ? toPublicCR(await getCR(appInstance.eventStore, guid))
          : null;
        res.json({
          guid: entity.guid,
          id: entity.id,
          name: entity.data?._displayName || entity.data?.name || entity.name,
          entityName: entity.data?.entityName,
          type: entity.type,
          data: entity.data,
          memberIds: entity.type === "group" ? ((entity as GroupDoc).memberIds ?? []) : undefined,
          formVersion: entity.formVersion,
          lastUpdated: entity.lastUpdated,
          changeRequest,
        });
      } catch {
        return res.status(404).json({ error: "Entity not found", guid });
      }
    }),
  );

  router.get(
    "/:guid/events",
    authenticateJWT,
    verifyRoleFromDatabase(userStore),
    validateTenantAccess,
    asyncHandler(async (req, res) => {
      const configId = getAuthorizedConfigId(req);
      const { guid } = req.params;

      const appInstance = await appInstanceStore.getAppInstance(configId);
      if (!appInstance) {
        return res.status(404).json({ error: "Tenant not found", configId });
      }

      const allEvents = await appInstance.edm.getAllEvents();

      // Filter events by entity GUID
      const entityEvents = allEvents.filter((event) => event.entityGuid === guid);

      // Sort by timestamp ascending (oldest first)
      const sortedEvents = entityEvents.sort(
        (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
      );

      res.json(sortedEvents);
    }),
  );

  return router;
}
