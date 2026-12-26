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

import type { EventStore } from "@idpass/data-collect-core";
import {
  CR_KEY_PREFIX,
  type CRRecord,
  computeDetailHash,
  deleteCR,
  getCR,
  listAllCRs,
  listInFlightCRs,
  setCR,
  summarizeCRs,
} from "../v2/changeRequestStore";

/**
 * Build a stub EventStore backed by an in-memory Map for the four metadata
 * methods used by changeRequestStore. All other EventStore methods are
 * unused — cast through `unknown` to avoid implementing the full interface.
 */
function makeStubEventStore(initial?: Record<string, string>): {
  store: EventStore;
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  const stub = {
    getMetadataValue: jest.fn(async (key: string) => data.get(key) ?? null),
    setMetadataValue: jest.fn(async (key: string, value: string) => {
      data.set(key, value);
    }),
    deleteMetadataValue: jest.fn(async (key: string) => {
      data.delete(key);
    }),
    listMetadataKeys: jest.fn(async (prefix: string) =>
      [...data.keys()].filter((k) => k.startsWith(prefix)),
    ),
  };
  return { store: stub as unknown as EventStore, data };
}

describe("changeRequestStore", () => {
  describe("getCR", () => {
    it("returns null when no record exists", async () => {
      const { store } = makeStubEventStore();
      expect(await getCR(store, "entity-1")).toBeNull();
    });

    it("returns parsed record when key present", async () => {
      const record: CRRecord = { reference: "CR-001", status: "pending" };
      const { store } = makeStubEventStore({
        "cr:entity-1": JSON.stringify(record),
      });
      expect(await getCR(store, "entity-1")).toEqual(record);
    });

    it("returns null when stored value is malformed JSON", async () => {
      const { store } = makeStubEventStore({ "cr:entity-1": "{not json" });
      expect(await getCR(store, "entity-1")).toBeNull();
    });
  });

  describe("setCR", () => {
    it("writes JSON-serialised record under cr:{entityGuid}", async () => {
      const { store, data } = makeStubEventStore();
      const record: CRRecord = { reference: "CR-002", status: "draft" };
      await setCR(store, "entity-2", record);
      expect(data.get("cr:entity-2")).toBe(JSON.stringify(record));
    });

    it("overwrites existing record", async () => {
      const { store, data } = makeStubEventStore({
        "cr:entity-3": JSON.stringify({ reference: "OLD", status: "draft" }),
      });
      const updated: CRRecord = { reference: "OLD", status: "pending" };
      await setCR(store, "entity-3", updated);
      expect(JSON.parse(data.get("cr:entity-3")!)).toEqual(updated);
    });
  });

  describe("deleteCR", () => {
    it("removes the record", async () => {
      const { store, data } = makeStubEventStore({
        "cr:entity-4": JSON.stringify({ reference: "CR", status: "draft" }),
      });
      await deleteCR(store, "entity-4");
      expect(data.has("cr:entity-4")).toBe(false);
    });

    it("is a no-op when record absent", async () => {
      const { store } = makeStubEventStore();
      await expect(deleteCR(store, "never")).resolves.toBeUndefined();
    });
  });

  describe("listInFlightCRs", () => {
    it("returns only non-terminal CRs (filters applied + rejected)", async () => {
      const { store } = makeStubEventStore({
        "cr:a": JSON.stringify({ reference: "A", status: "draft" } as CRRecord),
        "cr:b": JSON.stringify({ reference: "B", status: "pending" } as CRRecord),
        "cr:c": JSON.stringify({ reference: "C", status: "applied" } as CRRecord),
        "cr:d": JSON.stringify({ reference: "D", status: "rejected" } as CRRecord),
        "cr:e": JSON.stringify({ reference: "E", status: "approved" } as CRRecord),
        "cr:f": JSON.stringify({ reference: "F", status: "revision" } as CRRecord),
      });

      const result = await listInFlightCRs(store);
      const guids = result.map((r) => r.entityGuid).sort();
      expect(guids).toEqual(["a", "b", "e", "f"]);
      expect(result.every((r) => r.record.status !== "applied")).toBe(true);
      expect(result.every((r) => r.record.status !== "rejected")).toBe(true);
    });

    it("only scans keys with the cr: prefix", async () => {
      const { store } = makeStubEventStore({
        "cr:a": JSON.stringify({ reference: "A", status: "pending" } as CRRecord),
        "scope_hash": "deadbeef",
        "last_push_external_sync_timestamp": "2026-01-01T00:00:00Z",
      });

      const result = await listInFlightCRs(store);
      expect(result.map((r) => r.entityGuid)).toEqual(["a"]);
    });

    it("skips records that fail to parse", async () => {
      const { store } = makeStubEventStore({
        "cr:good": JSON.stringify({ reference: "G", status: "pending" } as CRRecord),
        "cr:bad": "{not json",
      });
      const result = await listInFlightCRs(store);
      expect(result.map((r) => r.entityGuid)).toEqual(["good"]);
    });

    it("returns empty array when no CRs exist", async () => {
      const { store } = makeStubEventStore();
      expect(await listInFlightCRs(store)).toEqual([]);
    });
  });

  describe("CR_KEY_PREFIX", () => {
    it("is exported as 'cr:' for cross-module key building", () => {
      expect(CR_KEY_PREFIX).toBe("cr:");
    });
  });

  describe("computeDetailHash", () => {
    it("is deterministic across nested key insertion order", () => {
      const a = { z: 1, nested: { b: "two", a: "one" }, arr: [{ y: 2, x: 1 }] };
      const b = { nested: { a: "one", b: "two" }, arr: [{ x: 1, y: 2 }], z: 1 };
      expect(computeDetailHash(a)).toBe(computeDetailHash(b));
    });

    it("hashes Date values by ISO timestamp instead of collapsing to {}", () => {
      const d1 = new Date("2026-05-01T00:00:00.000Z");
      const d2 = new Date("2026-05-02T00:00:00.000Z");
      const d1Copy = new Date("2026-05-01T00:00:00.000Z");
      expect(computeDetailHash({ birthDate: d1 })).toBe(computeDetailHash({ birthDate: d1Copy }));
      expect(computeDetailHash({ birthDate: d1 })).not.toBe(computeDetailHash({ birthDate: d2 }));
    });
  });

  describe("listAllCRs", () => {
    it("uses single-query listMetadataEntries when available without calling getMetadataValue", async () => {
      const getMetadataValue = jest.fn();
      const listMetadataKeys = jest.fn();
      const listMetadataEntries = jest.fn().mockResolvedValue([
        { key: "cr:e1", value: JSON.stringify({ reference: "R1", status: "pending" }) },
        { key: "cr:e2:42", value: JSON.stringify({ reference: "R2", status: "applied" }) },
        { key: "cr:bad", value: "{invalid" },
      ]);
      const store = {
        getMetadataValue,
        listMetadataKeys,
        listMetadataEntries,
      } as unknown as EventStore;

      const result = await listAllCRs(store);
      expect(listMetadataEntries).toHaveBeenCalledWith(CR_KEY_PREFIX);
      expect(getMetadataValue).not.toHaveBeenCalled();
      expect(listMetadataKeys).not.toHaveBeenCalled();
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        entityGuid: "e1",
        discriminator: "",
        record: { reference: "R1", status: "pending" },
      });
      expect(result[1]).toEqual({
        entityGuid: "e2",
        discriminator: "42",
        record: { reference: "R2", status: "applied" },
      });
    });

    it("falls back to listMetadataKeys + getMetadataValue when listMetadataEntries is absent", async () => {
      const { store } = makeStubEventStore({
        "cr:e1": JSON.stringify({ reference: "R1", status: "pending" } as CRRecord),
        "cr:e2": JSON.stringify({ reference: "R2", status: "applied" } as CRRecord),
      });
      const result = await listAllCRs(store);
      expect(result.map((r) => r.entityGuid).sort()).toEqual(["e1", "e2"]);
    });
  });

  describe("summarizeCRs", () => {
    it("counts all lifecycle states, inFlight, and revisionNeeded accurately", async () => {
      const { store } = makeStubEventStore({
        "cr:1": JSON.stringify({ reference: "R1", status: "pending" } as CRRecord),
        "cr:2": JSON.stringify({ reference: "R2", status: "draft" } as CRRecord),
        "cr:3": JSON.stringify({ reference: "R3", status: "approved" } as CRRecord),
        "cr:4": JSON.stringify({ reference: "R4", status: "revision" } as CRRecord),
        "cr:5": JSON.stringify({ reference: "R5", status: "rejected" } as CRRecord),
        "cr:6": JSON.stringify({ reference: "R6", status: "applied" } as CRRecord),
      });
      const summary = await summarizeCRs(store);
      expect(summary).toEqual({
        pending: 1,
        draft: 1,
        approved: 1,
        revision: 1,
        rejected: 1,
        applied: 1,
        inFlight: 4,
        revisionNeeded: 2,
      });
    });
  });
});
