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
  sha256Hex,
  canonicalizeJson,
  computeFormHash,
  bumpFormVersion,
  bumpSemver,
  isNewerProgramVersion,
  resolveEntityForm,
} from "../formVersioning";
import { EventApplierService } from "../../services/EventApplierService";
import { EntityDoc, EntityPair, EntityStore, EventStore, FormSubmission, SyncLevel } from "../../interfaces/types";

function createInMemoryStores(): { eventStore: EventStore; entityStore: EntityStore } {
  const events: FormSubmission[] = [];
  const entities = new Map<string, EntityPair>();

  const eventStore = {
    saveEvent: jest.fn(async (form: FormSubmission) => {
      events.push(form);
      return form.guid;
    }),
    getAllEvents: jest.fn(async () => [...events]),
    logAuditEntry: jest.fn(async () => undefined),
    getEvents: jest.fn(async () => [...events]),
  } as unknown as EventStore;

  const entityStore = {
    getEntity: jest.fn(async (id: string) => entities.get(id) ?? null),
    saveEntity: jest.fn(async (initial: EntityDoc | null, modified: EntityDoc) => {
      entities.set(modified.guid, { guid: modified.guid, initial, modified });
    }),
    getAllEntities: jest.fn(async () => Array.from(entities.values())),
    searchEntities: jest.fn(async () => []),
    savePotentialDuplicates: jest.fn(async () => undefined),
  } as unknown as EntityStore;

  return { eventStore, entityStore };
}

describe("formVersioning utilities", () => {
  test("sha256Hex matches standard SHA-256 test vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("computeFormHash is deterministic regardless of key order", () => {
    const hashA = computeFormHash({
      formio: { components: [{ key: "name", type: "textfield" }], display: "form" },
      entityType: "individual",
      dependsOn: "household",
      nameField: "name",
    });
    const hashB = computeFormHash({
      nameField: "name",
      dependsOn: "household",
      entityType: "individual",
      formio: { display: "form", components: [{ type: "textfield", key: "name" }] },
    });
    expect(hashA).toBe(hashB);
    expect(hashA).toHaveLength(64);
  });

  test("computeFormHash changes when schema or structural metadata changes", () => {
    const base = {
      formio: { components: [{ key: "name", type: "textfield" }] },
      entityType: "individual" as const,
      dependsOn: undefined,
      nameField: "name",
    };
    const baseHash = computeFormHash(base);
    const modifiedFieldHash = computeFormHash({
      ...base,
      formio: { components: [{ key: "name", type: "textfield" }, { key: "age", type: "number" }] },
    });
    const modifiedNameFieldHash = computeFormHash({
      ...base,
      nameField: "fullName",
    });
    expect(modifiedFieldHash).not.toBe(baseHash);
    expect(modifiedNameFieldHash).not.toBe(baseHash);
  });

  test("bumpFormVersion initializes and bumps patch/minor/major with 8-char hash suffix", () => {
    const hash1 = "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890";
    const hash2 = "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";

    const v1 = bumpFormVersion(undefined, hash1);
    expect(v1).toBe("1.0.0+abcdef12");

    expect(bumpFormVersion(v1, hash2, "patch")).toBe("1.0.1+12345678");
    expect(bumpFormVersion(v1, hash2, "minor")).toBe("1.1.0+12345678");
    expect(bumpFormVersion(v1, hash2, "major")).toBe("2.0.0+12345678");
    expect(bumpSemver("1", "patch")).toBe("1.0.1");
    expect(bumpSemver("v1.2.3", "patch")).toBe("1.2.4");
    expect(bumpSemver("V2.0.0", "minor")).toBe("2.1.0");
  });

  test.each(["1.2.3.4", "2024.spring", "release 7"])("bumpSemver keeps %s, which it cannot parse", (version) => {
    expect(bumpSemver(version, "patch")).toBe(version);
    expect(bumpSemver(` ${version} `, "major")).toBe(version);
  });

  test("bumpFormVersion tells definitions apart by hash when the version cannot be parsed", () => {
    const first = bumpFormVersion("1.2.3.4", "abcdef1234567890");
    expect(first).toBe("1.2.3.4+abcdef12");
    expect(bumpFormVersion(first, "1234567890abcdef")).toBe("1.2.3.4+12345678");
  });

  test.each([
    ["1.0.1", "1.0.0", true],
    ["1.0.10", "1.0.9", true],
    ["2", "1.9.9", true],
    ["1.2.3.5", "1.2.3.4", true],
    ["1.0.0", undefined, true],
    ["1.0.0", "1.0.0", false],
    ["1", "1.0.0", false],
    ["1.0.1", "1.2.3.4", false],
    [undefined, "1.0.0", false],
  ])("isNewerProgramVersion(%s, %s) is %s", (incoming, existing, expected) => {
    expect(isNewerProgramVersion(incoming, existing)).toBe(expected);
  });

  test("computeFormHash normalizes empty strings to null for optional metadata", () => {
    const hashEmpty = computeFormHash({
      formio: { components: [{ key: "name" }] },
      entityType: "",
      dependsOn: "",
      nameField: "",
    });
    const hashUndef = computeFormHash({
      formio: { components: [{ key: "name" }] },
      entityType: undefined,
      dependsOn: undefined,
      nameField: undefined,
    });
    expect(hashEmpty).toBe(hashUndef);
  });

  test("canonicalizeJson matches a JSON round trip, so a form hashes the same before and after it is stored", () => {
    const inMemory = {
      z: 1,
      a: { d: new Date(0), dropped: undefined, fn: () => 1, sym: Symbol("s") },
      list: [undefined, () => 1, Symbol("s"), NaN, Infinity, -0, null, "é\u2028", [], {}],
    };
    const stored = JSON.parse(JSON.stringify(inMemory));

    expect(canonicalizeJson(inMemory)).toBe(canonicalizeJson(stored));
    expect(JSON.parse(canonicalizeJson(inMemory))).toEqual(stored);
  });

  test("resolveEntityForm resolves active, archived, and fallback forms", () => {
    const active = [
      { name: "individual", version: "2.0.0+22222222", formio: { components: [{ key: "v2" }] } },
    ];
    const history = [
      { name: "individual", version: "1.0.0+11111111", formio: { components: [{ key: "v1" }] } },
    ];

    expect(resolveEntityForm(active, history, "individual", "2.0.0+22222222")).toBe(active[0]);
    expect(resolveEntityForm(active, history, "individual", "1.0.0+11111111")).toBe(history[0]);
    expect(resolveEntityForm(active, history, "individual", "0.9.0+00000000")).toBe(active[0]);
    expect(resolveEntityForm(active, history, "individual")).toBe(active[0]);
    expect(resolveEntityForm(active, history, "unknown")).toBeUndefined();
  });

  test("resolveEntityForm falls back to the newest archived version of a removed form", () => {
    const history = [
      { name: "visit", version: "1.0.0+11111111" },
      { name: "visit", version: "1.0.1+22222222" },
      { name: "other", version: "1.0.0+33333333" },
    ];

    expect(resolveEntityForm([], history, "visit", "1.0.0+11111111")).toBe(history[0]);
    expect(resolveEntityForm([], history, "visit")).toBe(history[1]);
  });

  test("a member added to a group does not take over the form version of the group", async () => {
    const { eventStore, entityStore } = createInMemoryStores();
    const applier = new EventApplierService(eventStore, entityStore);
    const base = { userId: "user-1", syncLevel: SyncLevel.LOCAL, formVersion: "1.0.0+aaaa1111" };
    await applier.submitForm({
      ...base,
      guid: "evt-1",
      entityGuid: "group-1",
      type: "create-group",
      data: { name: "Household", members: [{ guid: "inline", name: "Alice" }] },
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    await applier.submitForm({
      ...base,
      guid: "evt-2",
      entityGuid: "group-1",
      type: "add-member",
      data: { members: [{ guid: "added", name: "Bob" }] },
      timestamp: "2026-01-02T00:00:00.000Z",
    });

    expect((await entityStore.getEntity("group-1"))?.modified.formVersion).toBe("1.0.0+aaaa1111");
    expect((await entityStore.getEntity("inline"))?.modified.formVersion).toBeUndefined();
    expect((await entityStore.getEntity("added"))?.modified.formVersion).toBeUndefined();
  });

  test("EventApplierService preserves formVersion across create, partial update, and remote sync", async () => {
    const { eventStore, entityStore } = createInMemoryStores();
    const applier = new EventApplierService(eventStore, entityStore);

    const created = await applier.submitForm({
      guid: "evt-1",
      entityGuid: "ent-1",
      type: "create-individual",
      data: { name: "Alice", legacyField: "keep-me" },
      timestamp: "2026-01-01T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
      formVersion: "1.0.0+aaaa1111",
    });

    expect(created?.formVersion).toBe("1.0.0+aaaa1111");

    // Partial update without formVersion preserves existing formVersion and unknown fields
    const updated = await applier.submitForm({
      guid: "evt-2",
      entityGuid: "ent-1",
      type: "update-individual",
      data: { age: 31 },
      timestamp: "2026-01-02T00:00:00.000Z",
      userId: "user-1",
      syncLevel: SyncLevel.LOCAL,
    });

    expect(updated?.formVersion).toBe("1.0.0+aaaa1111");
    expect(updated?.data.legacyField).toBe("keep-me");
    expect(updated?.data.age).toBe(31);

    // Remote 2nd-cycle sync with newer timestamp and upgraded formVersion updates formVersion
    const synced = await applier.submitForm({
      guid: "evt-3",
      entityGuid: "ent-1",
      type: "update-individual",
      data: { newV2Field: "hello" },
      timestamp: new Date(Date.now() + 60_000).toISOString(),
      userId: "user-2",
      syncLevel: SyncLevel.REMOTE,
      formVersion: "2.0.0+bbbb2222",
    });

    expect(synced?.formVersion).toBe("2.0.0+bbbb2222");
    expect(synced?.data.legacyField).toBe("keep-me");
    expect(synced?.data.newV2Field).toBe("hello");
  });
});
