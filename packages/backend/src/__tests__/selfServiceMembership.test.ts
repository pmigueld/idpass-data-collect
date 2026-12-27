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

import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { EntityDataManager, EntityStoreImpl, EventApplierService, EventStoreImpl, SyncLevel } from "@idpass/data-collect-core";
import { InMemoryEntityStorageAdapter, InMemoryEventStorageAdapter } from "../../../adapter-mock/src/__tests__/helpers/inMemoryStores";
import { createSelfServiceRouter } from "../routes/selfServiceRoutes";
import { errorHandler } from "../middlewares/errorHandlers";

test("only external sync may set group membership records", async () => {
  process.env.JWT_SECRET = "test-secret-for-endpoints-0123456789";
  const events = new EventStoreImpl(new InMemoryEventStorageAdapter());
  const entities = new EntityStoreImpl(new InMemoryEntityStorageAdapter());
  const applier = new EventApplierService(events, entities);
  const edm = new EntityDataManager(events, entities, applier);
  const seed = (entityGuid: string, type: string, data: Record<string, unknown>) =>
    applier.submitForm({
      guid: `seed-${entityGuid}`,
      entityGuid,
      type,
      data,
      timestamp: new Date().toISOString(),
      userId: "seed",
      syncLevel: SyncLevel.REMOTE,
    });
  await seed("me", "create-individual", { name: "Me" });
  await seed("stranger", "create-individual", { name: "Stranger", phone: "original" });
  await seed("home", "create-group", { name: "Home", members: [{ guid: "me", type: "individual" }] });

  const config = {
    id: "t",
    name: "t",
    entityForms: [
      { name: "household", title: "H", entityType: "group", formio: { components: [] } },
    ],
    selfService: { enabled: true, authMethods: ["id"], allowedForms: ["household"], requireReview: false },
  };
  const app = express();
  app.use(express.json());
  app.use(
    "/api",
    createSelfServiceRouter(
      { appConfigStore: { getConfig: async () => config }, appInstanceStore: { getAppInstance: async () => ({ configId: "t", config, edm }) } } as never,
      { getAppInstance: async () => ({ configId: "t", config, edm }) } as never,
    ),
  );
  app.use(errorHandler);
  const token = jwt.sign({ scope: "self-service", identifier: "me", entityGuid: "home", tenantId: "t" }, process.env.JWT_SECRET, { expiresIn: "1h" });
  const post = (formData: Record<string, unknown>) =>
    request(app).post("/api/self-service/submit").set("Authorization", `Bearer ${token}`).send({ formType: "household", formData });

  const onlyRecords = await post({
    membershipRecords: [{ individualGuid: "stranger", membershipTypes: [], startDate: "2025-01-01", endDate: null }],
  });
  expect(onlyRecords.status).toBe(400);
  expect((await entities.getEntity("home"))!.modified).toMatchObject({ memberIds: ["me"] });

  const named = await post({ members: [{ guid: "stranger", type: "individual", phone: "changed" }] });
  expect(named.status).toBe(403);
  expect((await entities.getEntity("stranger"))!.modified.data.phone).toBe("original");
});
