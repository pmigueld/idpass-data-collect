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

import "core-js/stable/structured-clone";
import "fake-indexeddb/auto";

import { EventStoreImpl } from "../EventStore";
import { IndexedDbEventStorageAdapter } from "../../storage/IndexedDbEventStorageAdapter";
import { FormSubmission, SyncLevel } from "../../interfaces/types";

const mockWarn = jest.fn();
jest.mock("../../utils/logger", () => ({
  createLogger: () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: (...args: unknown[]) => mockWarn(...args),
    error: () => undefined,
  }),
}));

const event = (n: number, extra: Partial<FormSubmission> = {}): FormSubmission => ({
  guid: `event-${n}`,
  entityGuid: "person-1",
  type: "update-individual",
  data: { visits: n },
  timestamp: `2026-01-0${n}T00:00:00.000Z`,
  userId: "user",
  syncLevel: SyncLevel.REMOTE,
  ...extra,
});

const EVENTS = [event(1), event(2, { formVersion: "1.0.1+bbbb2222" })];

describe("hash anchor when a client upgrades", () => {
  const databases: IndexedDbEventStorageAdapter[] = [];

  const openDatabase = async (name: string) => {
    const adapter = new IndexedDbEventStorageAdapter(name);
    databases.push(adapter);
    await adapter.initialize();
    return adapter;
  };

  const start = async (adapter: IndexedDbEventStorageAdapter) => {
    const store = new EventStoreImpl(adapter);
    await store.initialize();
    return store;
  };

  /**
   * A database as a client from before form versions left it. That client stored the version of the
   * events it pulled but did not hash it, so its chain is the chain of the same events without one.
   */
  const oldClientDatabase = async (name: string, stored: FormSubmission[], hashed = stored) => {
    const unversioned = await start(await openDatabase(`${name}-unversioned`));
    for (const each of hashed) await unversioned.saveEvent({ ...each, formVersion: undefined });

    const adapter = await openDatabase(name);
    await adapter.saveEvents(stored);
    const anchor = `v3:${unversioned.getLatestHash()}`;
    await adapter.persistHashAnchor(anchor);
    return { adapter, anchor };
  };

  beforeEach(() => mockWarn.mockClear());

  afterEach(async () => {
    for (const adapter of databases.splice(0)) {
      await adapter.clearStore();
      await adapter.closeConnection();
    }
  });

  test("does not report tampering for a versioned event that the old client pulled", async () => {
    const { adapter } = await oldClientDatabase("upgrade", EVENTS);

    const store = await start(adapter);

    expect(mockWarn).not.toHaveBeenCalled();
    expect(await adapter.getPersistedHashAnchor()).toBe(`v4:${store.getLatestHash()}`);

    // The next starts check the new anchor.
    await store.saveEvent(event(3, { formVersion: "1.0.2+cccc3333" }));
    await start(adapter);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  test("still reports a chain that was changed before the upgrade, on every start", async () => {
    const tampered = [event(1, { data: { visits: 99 } }), EVENTS[1]];
    const { adapter, anchor } = await oldClientDatabase("tampered", tampered, EVENTS);

    for (let starts = 1; starts <= 2; starts++) {
      await start(adapter);
      expect(mockWarn).toHaveBeenCalledTimes(starts);
      expect(mockWarn.mock.lastCall[1]).toContain("Hash chain anchor mismatch");
      expect(await adapter.getPersistedHashAnchor()).toBe(anchor);
    }
  });

  test("reports a form version that was changed after the upgrade", async () => {
    const original = await start(await openDatabase("original"));
    for (const each of EVENTS) await original.saveEvent(each);

    const adapter = await openDatabase("changed-version");
    await adapter.saveEvents([EVENTS[0], { ...EVENTS[1], formVersion: "9.9.9+ffffffff" }]);
    await adapter.persistHashAnchor(`v4:${original.getLatestHash()}`);
    await start(adapter);

    expect(mockWarn).toHaveBeenCalledTimes(1);
  });
});
