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

import { v4 as uuidv4 } from "uuid";
import { FormSubmission, SyncLevel } from "../../interfaces/types";
import { EntityStoreImpl } from "../../components/EntityStore";
import { EventStoreImpl } from "../../components/EventStore";
import { PostgresEntityStorageAdapter } from "../../storage/PostgresEntityStorageAdapter";
import { PostgresEventStorageAdapter } from "../../storage/PostgresEventStorageAdapter";
import { EventApplierService } from "../EventApplierService";
import { SnapshotService } from "../SnapshotService";

const describeIfPostgres = process.env.POSTGRES_TEST ? describe : describe.skip;

describeIfPostgres("SnapshotService with PostgreSQL", () => {
  test("a rebuild restores the form version from the stored events", async () => {
    const url = process.env.POSTGRES_TEST!.replace(/ /g, "%20");
    const tenantId = "snapshot-form-version";
    const eventStore = new EventStoreImpl(new PostgresEventStorageAdapter(url, tenantId));
    const entityStore = new EntityStoreImpl(new PostgresEntityStorageAdapter(url, tenantId));
    const applier = new EventApplierService(eventStore, entityStore);
    const snapshots = new SnapshotService(url, applier, tenantId);
    const entityGuid = uuidv4();
    const submit = (event: Pick<FormSubmission, "type" | "timestamp" | "formVersion">) =>
      applier.submitForm({
        ...event,
        guid: uuidv4(),
        entityGuid,
        data: { name: "Alice" },
        userId: "user-1",
        syncLevel: SyncLevel.LOCAL,
      });
    await eventStore.initialize();
    await entityStore.initialize();
    await snapshots.initialize();
    try {
      await submit({ type: "create-individual", timestamp: "2026-01-01T00:00:00.000Z", formVersion: "1.0.0+aaaa1111" });
      await snapshots.createSnapshot(entityGuid);
      await submit({ type: "update-individual", timestamp: "2026-01-02T00:00:00.000Z", formVersion: "1.0.1+bbbb2222" });
      // The entity row is lost, so everything has to come from the snapshot and the later events.
      await entityStore.deleteEntity(entityGuid);

      expect((await snapshots.rebuildFromSnapshot(entityGuid))?.formVersion).toBe("1.0.1+bbbb2222");
    } finally {
      await snapshots.clearStore();
      await eventStore.clearStore();
      await entityStore.clearStore();
      await snapshots.closeConnection();
      await eventStore.closeConnection();
      await entityStore.closeConnection();
    }
  });
});
