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

import { EntityStoreImpl, EventApplierService, EventStoreImpl, SyncLevel } from "@idpass/data-collect-core";
import { InMemoryEntityStorageAdapter, InMemoryEventStorageAdapter } from "../../../adapter-mock/src/__tests__/helpers/inMemoryStores";
import OpenSppV2SyncAdapter from "../v2/OpenSppV2SyncAdapter";

const patchIndividual = jest.fn(async () => ({ type: "Individual", identifier: [] }));
jest.mock("../v2/OpenSppV2Client", () => {
  const actual = jest.requireActual("../v2/OpenSppV2Client");
  return {
    __esModule: true,
    ...actual,
    OpenSppV2Client: jest.fn().mockImplementation(() => ({
      authenticate: jest.fn(async () => undefined),
      isAuthenticated: () => true,
      formatIdentifier: (system: string, value: string) => `${system}|${value}`,
      createIdentifier: (system: string, value: string) => ({ system, value }),
      getIndividual: jest.fn(async () => ({ type: "Individual", identifier: [{ system: "s", value: "ext-1" }], meta: { versionId: "1" } })),
      getGroup: jest.fn(async () => null),
      patchIndividual,
      patchGroup: jest.fn(async () => ({})),
      createIndividual: jest.fn(async (resource: unknown) => resource),
      createGroup: jest.fn(async (resource: unknown) => resource),
      searchIndividuals: jest.fn(async () => ({ data: [], meta: { total: 0 } })),
      searchGroups: jest.fn(async () => ({ data: [], meta: { total: 0 } })),
    })),
    default: jest.fn(),
  };
});

async function personEditedBy(syncLevel: SyncLevel, member: Record<string, unknown>) {
  patchIndividual.mockClear();
  const events = new EventStoreImpl(new InMemoryEventStorageAdapter());
  const entities = new EntityStoreImpl(new InMemoryEntityStorageAdapter());
  const applier = new EventApplierService(events, entities);
  await applier.submitForm({
    guid: "create-person",
    entityGuid: "p1",
    type: "create-individual",
    data: { name: "Ada", phone: "1", externalId: "ext-1" },
    timestamp: new Date().toISOString(),
    userId: "u",
    syncLevel: SyncLevel.EXTERNAL,
  });
  await applier.submitForm({
    guid: "create-group",
    entityGuid: "g1",
    type: "create-group",
    data: { name: "Home", members: [{ guid: "p1", type: "individual", ...member }] },
    timestamp: new Date().toISOString(),
    userId: "u",
    syncLevel,
  });
  const adapter = new OpenSppV2SyncAdapter(events, applier, {
    type: "openspp-v2-adapter",
    url: "http://openspp.example",
    adapterConfig: { clientId: "a", clientSecret: "b" },
  } as never);
  await adapter.pushData();
  return entities.getEntity("p1");
}

describe("member edits inside a group event", () => {
  it("sends a device edit of a member to OpenSPP", async () => {
    const person = await personEditedBy(SyncLevel.REMOTE, { name: "Ada", phone: "2" });
    expect(person!.modified.data.phone).toBe("2");
    expect(person!.initial!.version).not.toBe(person!.modified.version);
    expect(patchIndividual).toHaveBeenCalled();
  });

  it("leaves a member that is only referred to untouched", async () => {
    const person = await personEditedBy(SyncLevel.REMOTE, { type: "individual" });
    expect(person!.modified.data.phone).toBe("1");
    expect(person!.initial!.version).toBe(person!.modified.version);
    expect(patchIndividual).not.toHaveBeenCalled();
  });
});
