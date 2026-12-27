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

/**
 * A4 push-path tests for the V2 adapter `submitVia: "change-request"` mode.
 *
 * Verifies:
 *   - `direct` mode unchanged (regression guard for A4).
 *   - Fresh CR push: POST /ChangeRequest + POST /$submit, metadata persisted.
 *   - Idempotency: re-push with `pending`/`applied` records skips silently.
 *   - Recovery: re-push with `draft` only re-submits, no second create.
 *   - Terminal CR: `rejected`/`revision` surfaces as failed without retry.
 *   - Update vs create CR payload shape (registrant + requestType.code).
 *   - Group-create CR.
 *   - Submit failure leaves metadata in `draft` for next-run recovery.
 */

import type { EventStore, ExternalSyncConfig, EntityPair } from "@idpass/data-collect-core";
import { EntityType } from "@idpass/data-collect-core";
import OpenSppV2SyncAdapter from "../v2/OpenSppV2SyncAdapter";
import { EventApplierService } from "@idpass/data-collect-core";
import type {
  ChangeRequestCreate,
  ChangeRequestResponse,
} from "../v2/ChangeRequestTypes";
import type { CRRecord } from "../v2/changeRequestStore";

// ----- mock V2 client -----
const mockV2ClientImplementation = {
  authenticate: jest.fn().mockResolvedValue(undefined),
  isAuthenticated: jest.fn().mockReturnValue(true),
  formatIdentifier: jest.fn((system: string, value: string) => `${system}|${value}`),
  createIdentifier: jest.fn((system: string, value: string) => ({ system, value })),
  getIndividual: jest.fn().mockResolvedValue(null),
  searchIndividuals: jest.fn().mockResolvedValue({
    data: [],
    meta: { total: 0, count: 0, offset: 0 },
    links: { self: "/api/v2/spp/Individual" },
  }),
  createIndividual: jest.fn().mockImplementation(() => ({ type: "Individual", identifier: [] })),
  updateIndividual: jest.fn(),
  patchIndividual: jest.fn().mockImplementation(() => ({ type: "Individual", identifier: [] })),
  getGroup: jest.fn().mockResolvedValue(null),
  searchGroups: jest.fn().mockResolvedValue({
    data: [],
    meta: { total: 0, count: 0, offset: 0 },
    links: { self: "/api/v2/spp/Group" },
  }),
  createGroup: jest.fn().mockImplementation(() => ({ type: "Group", identifier: [] })),
  updateGroup: jest.fn(),
  patchGroup: jest.fn().mockImplementation(() => ({ type: "Group", identifier: [] })),
  // CR endpoints
  createChangeRequest: jest.fn(),
  submitChangeRequest: jest.fn(),
  getChangeRequest: jest.fn(),
  updateChangeRequest: jest.fn(),
};

jest.mock("../v2/OpenSppV2Client", () => {
  const actual = jest.requireActual("../v2/OpenSppV2Client");
  return {
    __esModule: true,
    OpenSppV2Client: jest.fn().mockImplementation(() => mockV2ClientImplementation),
    default: jest.fn().mockImplementation(() => mockV2ClientImplementation),
    PreconditionFailedError: actual.PreconditionFailedError,
    ConflictError: actual.ConflictError,
    ChangeRequestRevisionNeededError: actual.ChangeRequestRevisionNeededError,
  };
});

// ----- helpers -----

/** Build a Map-backed EventStore stub matching the metadata API surface. */
function makeEventStore(initialMetadata?: Record<string, string>): {
  store: jest.Mocked<EventStore>;
  metadata: Map<string, string>;
} {
  const metadata = new Map<string, string>(Object.entries(initialMetadata ?? {}));
  const store = {
    getAllEvents: jest.fn(),
    getEventsSince: jest.fn(),
    getLastPushExternalSyncTimestamp: jest.fn().mockResolvedValue("1970-01-01T00:00:00.000Z"),
    setLastPushExternalSyncTimestamp: jest.fn(),
    getLastPullExternalSyncTimestamp: jest.fn().mockResolvedValue("1970-01-01T00:00:00.000Z"),
    setLastPullExternalSyncTimestamp: jest.fn(),
    getMetadataValue: jest.fn(async (k: string) => metadata.get(k) ?? null),
    setMetadataValue: jest.fn(async (k: string, v: string) => {
      metadata.set(k, v);
    }),
    deleteMetadataValue: jest.fn(async (k: string) => {
      metadata.delete(k);
    }),
    listMetadataKeys: jest.fn(async (prefix: string) =>
      [...metadata.keys()].filter((k) => k.startsWith(prefix)),
    ),
  } as unknown as jest.Mocked<EventStore>;
  return { store, metadata };
}

function makeApplierService(
  entityPairs: EntityPair[] = [],
): jest.Mocked<EventApplierService> {
  const mockEntityStore = {
    getAllEntities: jest.fn().mockResolvedValue(entityPairs),
    getModifiedEntitiesSince: jest.fn().mockResolvedValue(entityPairs),
    getEntity: jest.fn().mockResolvedValue(entityPairs[0] ?? null),
    getEntityByExternalId: jest.fn().mockResolvedValue(null),
    saveEntity: jest.fn(),
  };
  return {
    submitForm: jest.fn(),
    getEntityStore: jest.fn().mockReturnValue(mockEntityStore),
  } as unknown as jest.Mocked<EventApplierService>;
}

function configWithMode(mode: "direct" | "change-request" | undefined): ExternalSyncConfig {
  const adapterConfig: ExternalSyncConfig["adapterConfig"] = {
    clientId: "client",
    clientSecret: "secret",
    batchSize: 50,
    includeStudioExtensions: "true",
  };
  if (mode !== undefined) {
    adapterConfig.submitVia = mode;
  }
  return {
    type: "openspp-v2-adapter",
    url: "http://openspp.example.com",
    adapterConfig,
  };
}

function individualPair(opts: {
  guid: string;
  externalId?: string;
  firstName?: string;
  lastName?: string;
}): EntityPair {
  const data: Record<string, unknown> = {
    entityName: "individual",
    firstName: opts.firstName ?? "Jane",
    lastName: opts.lastName ?? "Doe",
  };
  if (opts.externalId) data.externalId = opts.externalId;
  return {
    guid: opts.guid,
    initial: {
      id: `e-${opts.guid}`,
      guid: opts.guid,
      type: EntityType.Individual,
      version: 1,
      ...(opts.externalId ? { externalId: opts.externalId } : {}),
      data,
      lastUpdated: "2024-01-01T12:00:00.000Z",
    },
    modified: {
      id: `e-${opts.guid}`,
      guid: opts.guid,
      type: EntityType.Individual,
      version: opts.externalId ? 2 : 1,
      ...(opts.externalId ? { externalId: opts.externalId } : {}),
      data,
      lastUpdated: "2024-01-02T12:00:00.000Z",
    },
  };
}

function groupPair(opts: { guid: string; externalId?: string; name?: string }): EntityPair {
  const data: Record<string, unknown> = {
    entityName: "group",
    name: opts.name ?? "Santos Household",
    groupType: "household",
  };
  if (opts.externalId) data.externalId = opts.externalId;
  return {
    guid: opts.guid,
    initial: {
      id: `g-${opts.guid}`,
      guid: opts.guid,
      type: EntityType.Group,
      version: 1,
      ...(opts.externalId ? { externalId: opts.externalId } : {}),
      data,
      lastUpdated: "2024-01-01T12:00:00.000Z",
    },
    modified: {
      id: `g-${opts.guid}`,
      guid: opts.guid,
      type: EntityType.Group,
      version: opts.externalId ? 2 : 1,
      ...(opts.externalId ? { externalId: opts.externalId } : {}),
      data,
      lastUpdated: "2024-01-02T12:00:00.000Z",
    },
  };
}

function crResponse(overrides: Partial<ChangeRequestResponse> = {}): ChangeRequestResponse {
  return {
    type: "ChangeRequest",
    reference: "CR/2026/00001",
    requestType: { code: "edit_individual" },
    status: "draft",
    registrant: { system: "datacollect:guid", value: "e-1" },
    ...overrides,
  };
}

function readStoredCR(metadata: Map<string, string>, entityGuid: string): CRRecord | null {
  const raw = metadata.get(`cr:${entityGuid}`);
  if (!raw) return null;
  return JSON.parse(raw) as CRRecord;
}

beforeEach(() => {
  jest.clearAllMocks();
  // Keep default-no-op resolved values for mocks that aren't set per test.
  mockV2ClientImplementation.searchIndividuals.mockResolvedValue({
    data: [],
    meta: { total: 0, count: 0, offset: 0 },
    links: { self: "" },
  });
  mockV2ClientImplementation.searchGroups.mockResolvedValue({
    data: [],
    meta: { total: 0, count: 0, offset: 0 },
    links: { self: "" },
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'direct' regression", () => {
  it("hits /Individual create when submitVia is unset (default direct)", async () => {
    const pair = individualPair({ guid: "ind-direct-1" });
    const { store } = makeEventStore();
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode(undefined));

    mockV2ClientImplementation.createIndividual.mockResolvedValueOnce({
      type: "Individual",
      identifier: [{ system: "urn:openspp:vocab:id-type#system_id", value: "ind-direct-1" }],
      meta: { versionId: "v1" },
    });

    const result = await adapter.pushData();

    expect(result).toEqual({ pushed: 1, failed: 0, skipped: 0, errors: [] });
    expect(mockV2ClientImplementation.createIndividual).toHaveBeenCalledTimes(1);
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.submitChangeRequest).not.toHaveBeenCalled();
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'change-request' fresh push", () => {
  it("creates and submits a CR for a brand-new individual, no /Individual write", async () => {
    const pair = individualPair({ guid: "ind-cr-fresh-1", firstName: "Jane", lastName: "Doe" });
    const { store, metadata } = makeEventStore();
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00100",
        status: "draft",
        registrant: { system: "datacollect:guid", value: "ind-cr-fresh-1" },
        requestType: { code: "add_individual" },
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00100",
        status: "pending",
        submittedDate: "2026-05-04T10:00:00Z",
        requestType: { code: "add_individual" },
      }),
    );

    const result = await adapter.pushData();

    expect(result).toEqual({ pushed: 1, failed: 0, skipped: 0, errors: [] });
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(1);
    expect(mockV2ClientImplementation.submitChangeRequest).toHaveBeenCalledWith("CR/2026/00100");
    expect(mockV2ClientImplementation.createIndividual).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.patchIndividual).not.toHaveBeenCalled();

    const created = mockV2ClientImplementation.createChangeRequest.mock.calls[0][0] as ChangeRequestCreate;
    expect(created.type).toBe("ChangeRequest");
    expect(created.requestType.code).toBe("add_individual");
    // Create CR uses placeholder registrant.
    expect(created.registrant.system).toBe("datacollect:guid");
    expect(created.registrant.value).toBe("ind-cr-fresh-1");
    expect(created.detail).toEqual(
      expect.objectContaining({ type: "Individual" }),
    );
    expect(created.description).toBe("DataCollect entity ind-cr-fresh-1");

    const stored = readStoredCR(metadata, "ind-cr-fresh-1");
    expect(stored).toEqual(
      expect.objectContaining({
        reference: "CR/2026/00100",
        status: "pending",
        submittedAt: "2026-05-04T10:00:00Z",
      }),
    );
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'change-request' idempotency", () => {
  it("skips when an existing CR is in 'pending' status", async () => {
    const pair = individualPair({ guid: "ind-pending-1" });
    const { store } = makeEventStore({
      "cr:ind-pending-1": JSON.stringify({
        reference: "CR/2026/00050",
        status: "pending",
        submittedAt: "2026-05-01T00:00:00Z",
      } as CRRecord),
    });
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    const result = await adapter.pushData();

    expect(result).toEqual({ pushed: 1, failed: 0, skipped: 0, errors: [] });
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.submitChangeRequest).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.createIndividual).not.toHaveBeenCalled();
  });

  it("skips when an existing CR is in 'applied' status", async () => {
    const pair = individualPair({ guid: "ind-applied-1" });
    const { store } = makeEventStore({
      "cr:ind-applied-1": JSON.stringify({
        reference: "CR/2026/00060",
        status: "applied",
      } as CRRecord),
    });
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    const result = await adapter.pushData();

    expect(result).toEqual({ pushed: 1, failed: 0, skipped: 0, errors: [] });
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.submitChangeRequest).not.toHaveBeenCalled();
  });

  it("skips when an existing CR is in 'approved' status", async () => {
    const pair = individualPair({ guid: "ind-approved-1" });
    const { store } = makeEventStore({
      "cr:ind-approved-1": JSON.stringify({
        reference: "CR/2026/00070",
        status: "approved",
      } as CRRecord),
    });
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    const result = await adapter.pushData();

    expect(result).toEqual({ pushed: 1, failed: 0, skipped: 0, errors: [] });
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'change-request' draft recovery", () => {
  it("re-submits an existing draft CR without creating a new one", async () => {
    const pair = individualPair({ guid: "ind-draft-1" });
    const { store, metadata } = makeEventStore({
      "cr:ind-draft-1": JSON.stringify({
        reference: "CR/2026/00080",
        status: "draft",
      } as CRRecord),
    });
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00080",
        status: "pending",
        submittedDate: "2026-05-04T11:00:00Z",
      }),
    );

    const result = await adapter.pushData();

    expect(result).toEqual({ pushed: 1, failed: 0, skipped: 0, errors: [] });
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.submitChangeRequest).toHaveBeenCalledWith("CR/2026/00080");

    const stored = readStoredCR(metadata, "ind-draft-1");
    expect(stored).toEqual(
      expect.objectContaining({
        reference: "CR/2026/00080",
        status: "pending",
        submittedAt: "2026-05-04T11:00:00Z",
      }),
    );
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'change-request' rejected/revision", () => {
  it("surfaces 'rejected' as a failed entity without retrying or hitting the API", async () => {
    const pair = individualPair({ guid: "ind-rej-1" });
    const { store } = makeEventStore({
      "cr:ind-rej-1": JSON.stringify({
        reference: "CR/2026/00090",
        status: "rejected",
        rejectionReason: "Bad name",
      } as CRRecord),
    });
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    const result = await adapter.pushData();

    expect(result.pushed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].entityGuid).toBe("ind-rej-1");
    expect(result.errors[0].message).toMatch(/rejected/);
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.submitChangeRequest).not.toHaveBeenCalled();
  });

  it("surfaces 'revision' as a failed entity without retrying", async () => {
    const pair = individualPair({ guid: "ind-rev-1" });
    const { store } = makeEventStore({
      "cr:ind-rev-1": JSON.stringify({
        reference: "CR/2026/00091",
        status: "revision",
      } as CRRecord),
    });
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    const result = await adapter.pushData();

    expect(result.failed).toBe(1);
    expect(result.errors[0].message).toMatch(/revision/);
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'change-request' update path", () => {
  it("uses 'edit_individual' code and the existing externalId as registrant", async () => {
    const pair = individualPair({
      guid: "ind-upd-1",
      externalId: "openspp-id-42",
      firstName: "Janet",
      lastName: "Smith",
    });
    const { store } = makeEventStore();
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00200",
        status: "draft",
        requestType: { code: "edit_individual" },
        registrant: { system: "urn:openspp:vocab:id-type#system_id", value: "openspp-id-42" },
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00200",
        status: "pending",
        submittedDate: "2026-05-04T12:00:00Z",
      }),
    );

    const result = await adapter.pushData();

    expect(result).toEqual({ pushed: 1, failed: 0, skipped: 0, errors: [] });

    const created = mockV2ClientImplementation.createChangeRequest.mock.calls[0][0] as ChangeRequestCreate;
    expect(created.requestType.code).toBe("edit_individual");
    expect(created.registrant).toEqual(
      expect.objectContaining({
        system: "urn:openspp:vocab:id-type#system_id",
        value: "openspp-id-42",
      }),
    );
    expect(mockV2ClientImplementation.patchIndividual).not.toHaveBeenCalled();
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'change-request' group create", () => {
  it("uses 'add_group' code and posts via /ChangeRequest", async () => {
    const pair = groupPair({ guid: "grp-cr-1", name: "New Household" });
    const { store, metadata } = makeEventStore();
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00300",
        status: "draft",
        requestType: { code: "add_group" },
        registrant: { system: "datacollect:guid", value: "grp-cr-1" },
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00300",
        status: "pending",
        submittedDate: "2026-05-04T13:00:00Z",
        requestType: { code: "add_group" },
      }),
    );

    const result = await adapter.pushData();

    expect(result).toEqual({ pushed: 1, failed: 0, skipped: 0, errors: [] });
    expect(mockV2ClientImplementation.createGroup).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.patchGroup).not.toHaveBeenCalled();

    const created = mockV2ClientImplementation.createChangeRequest.mock.calls[0][0] as ChangeRequestCreate;
    expect(created.requestType.code).toBe("add_group");
    expect(created.registrant.value).toBe("grp-cr-1");
    expect(created.detail).toEqual(expect.objectContaining({ type: "Group" }));

    const stored = readStoredCR(metadata, "grp-cr-1");
    expect(stored?.status).toBe("pending");
    expect(stored?.reference).toBe("CR/2026/00300");
  });

  it("defers a follow-up group edit when the applied create CR registrant is unbound", async () => {
    const pair = groupPair({ guid: "grp-unbound-followup", name: "New Household" });
    pair.modified.version = 2;
    const { store } = makeEventStore({
      "cr:grp-unbound-followup": JSON.stringify({
        reference: "CR/2026/00310",
        status: "applied",
        submittedAt: "2026-05-04T13:00:00Z",
        entityVersion: 1,
      } as CRRecord),
    });
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    const result = await adapter.pushData();

    expect(result.failed).toBe(1);
    expect(result.errors[0].code).toBe("CR_REGISTRANT_UNBOUND");
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'change-request' watermark advance", () => {
  it("advances the push watermark when the only failures are permanently-blocked CR_REVISION_NEEDED entities", async () => {
    // One entity has a `rejected` CR (permanently blocked until operator
    // resets it on OpenSPP). The watermark must advance so successful pushes
    // are not re-considered every cycle.
    const blocked = individualPair({ guid: "ind-rej-watermark" });
    const fresh = individualPair({ guid: "ind-fresh-watermark" });
    const { store } = makeEventStore({
      "cr:ind-rej-watermark": JSON.stringify({
        reference: "CR/2026/00091",
        status: "rejected",
        rejectionReason: "Bad name",
      } as CRRecord),
    });
    const applier = makeApplierService([blocked, fresh]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("change-request"));

    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00500",
        status: "draft",
        registrant: { system: "datacollect:guid", value: "ind-fresh-watermark" },
        requestType: { code: "add_individual" },
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00500",
        status: "pending",
        submittedDate: "2026-05-04T10:00:00Z",
        requestType: { code: "add_individual" },
      }),
    );

    const result = await adapter.pushData();

    // 1 pushed, 1 failed (the rejected CR is permanently blocked).
    expect(result.pushed).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors[0].code).toBe("CR_REVISION_NEEDED");
    expect(result.errors[0].retryable).toBe(false);

    // Watermark MUST advance — only permanently-blocked CR failures remain.
    expect(store.setLastPushExternalSyncTimestamp).toHaveBeenCalledTimes(1);
  });

  it("holds the push watermark when retryable PUSH_FAILED errors remain", async () => {
    // Use a direct-mode push so we can force a retryable network failure
    // without involving the CR pipeline. The watermark MUST NOT advance.
    const pair = individualPair({ guid: "ind-retry-watermark" });
    const { store } = makeEventStore();
    const applier = makeApplierService([pair]);
    const cfg: ExternalSyncConfig = {
      ...configWithMode("direct"),
      adapterConfig: {
        ...((configWithMode("direct").adapterConfig ?? {}) as Record<string, unknown>),
        maxRetries: 0,
      },
    };
    const adapter = new OpenSppV2SyncAdapter(store, applier, cfg);

    mockV2ClientImplementation.createIndividual.mockRejectedValueOnce(
      new Error("boom: 503 Service Unavailable"),
    );

    const result = await adapter.pushData();

    expect(result.failed).toBe(1);
    expect(result.errors[0].code).toBe("PUSH_FAILED");
    expect(result.errors[0].retryable).toBe(true);

    // Watermark stays put — the failure is retryable.
    expect(store.setLastPushExternalSyncTimestamp).not.toHaveBeenCalled();
  });
});

describe("OpenSppV2SyncAdapter — submitVia: 'change-request' submit failure", () => {
  it("leaves metadata in 'draft' when $submit fails so next run can retry", async () => {
    const pair = individualPair({ guid: "ind-submit-fail-1" });
    const { store, metadata } = makeEventStore();
    const applier = makeApplierService([pair]);
    // Single test: zero retries so the failure surfaces immediately.
    const cfg: ExternalSyncConfig = {
      ...configWithMode("change-request"),
      adapterConfig: {
        ...((configWithMode("change-request").adapterConfig ?? {}) as Record<string, unknown>),
        maxRetries: 0,
      },
    };
    const adapter = new OpenSppV2SyncAdapter(store, applier, cfg);

    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00400",
        status: "draft",
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockRejectedValueOnce(
      new Error("boom: 500 Internal Server Error"),
    );

    const result = await adapter.pushData();

    expect(result.pushed).toBe(0);
    expect(result.failed).toBe(1);

    const stored = readStoredCR(metadata, "ind-submit-fail-1");
    expect(stored).toMatchObject({
      reference: "CR/2026/00400",
      status: "draft",
    });
  });
});

describe("OpenSppV2SyncAdapter — enrol-in-program CR push", () => {
  it("emits one assign_program CR per pendingProgramEnrolment, keyed on programId", async () => {
    const pair = groupPair({ guid: "g-enrol-1", externalId: "openspp-grp-001", name: "Santos HH" });
    // Stamp two pending enrolments on the entity (applier output).
    (pair.modified.data as Record<string, unknown>).pendingProgramEnrolments = [
      { programId: 42, programName: "Cash Transfer" },
      { programId: 99 },
    ];
    const { store, metadata } = makeEventStore();
    const applier = makeApplierService([pair]);
    // Run in direct mode so we know enrolments still flow regardless of submitVia.
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("direct"));

    mockV2ClientImplementation.createChangeRequest.mockImplementation(
      async (payload: ChangeRequestCreate): Promise<ChangeRequestResponse> => ({
        type: "ChangeRequest",
        reference: `CR/2026/0${(payload.detail as { program_id: number }).program_id}`,
        requestType: payload.requestType,
        status: "draft",
        registrant: payload.registrant,
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockImplementation(
      async (ref: string): Promise<ChangeRequestResponse> => ({
        type: "ChangeRequest",
        reference: ref,
        requestType: { code: "assign_program" },
        status: "pending",
        registrant: { system: "urn:openspp:vocab:id-type", value: "openspp-grp-001" },
        submittedDate: "2026-05-14T01:00:00.000Z",
      }),
    );

    const result = await adapter.pushData();
    expect(result.failed).toBe(0);

    // Two CRs created — one per program.
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(2);
    const first = mockV2ClientImplementation.createChangeRequest.mock.calls[0][0] as ChangeRequestCreate;
    expect(first.requestType).toEqual({ code: "assign_program" });
    // CR registrant strips the #code fragment from identifier system URI.
    expect(first.registrant).toEqual({
      system: "urn:openspp:vocab:id-type",
      value: "openspp-grp-001",
      display: "Santos HH",
    });
    expect(first.detail).toEqual({ program_id: 42 });

    // Idempotency keys split per program — both stored.
    expect(metadata.get("cr:g-enrol-1:42")).toBeTruthy();
    expect(metadata.get("cr:g-enrol-1:99")).toBeTruthy();
    const stored42 = JSON.parse(metadata.get("cr:g-enrol-1:42")!);
    expect(stored42.reference).toBe("CR/2026/042");
    expect(stored42.status).toBe("pending");
  });

  it("skips an enrolment whose CR is already pending on a second push", async () => {
    const pair = groupPair({ guid: "g-enrol-2", externalId: "openspp-grp-002" });
    (pair.modified.data as Record<string, unknown>).pendingProgramEnrolments = [{ programId: 7 }];
    const { store, metadata } = makeEventStore({
      "cr:g-enrol-2:7": JSON.stringify({ reference: "CR/2026/00007", status: "pending" } as CRRecord),
    });
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("direct"));

    await adapter.pushData();

    // No new CR created — idempotency hit.
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
    expect(mockV2ClientImplementation.submitChangeRequest).not.toHaveBeenCalled();
    // Metadata still pending; not overwritten.
    expect(JSON.parse(metadata.get("cr:g-enrol-2:7")!)).toEqual({
      reference: "CR/2026/00007",
      status: "pending",
    });
  });

  it("ignores invalid enrolment entries without aborting the push", async () => {
    const pair = groupPair({ guid: "g-enrol-3", externalId: "openspp-grp-003" });
    (pair.modified.data as Record<string, unknown>).pendingProgramEnrolments = [
      { programId: "not-a-number" },
      null,
      { programId: 11 },
    ];
    const { store } = makeEventStore();
    const applier = makeApplierService([pair]);
    const adapter = new OpenSppV2SyncAdapter(store, applier, configWithMode("direct"));

    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({ reference: "CR/2026/00011", status: "draft" }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({ reference: "CR/2026/00011", status: "pending", submittedDate: "2026-05-14T01:00:00.000Z" }),
    );

    const result = await adapter.pushData();
    expect(result.failed).toBe(0);
    // Only the one valid entry triggers a CR.
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(1);
    const call = mockV2ClientImplementation.createChangeRequest.mock.calls[0][0] as ChangeRequestCreate;
    expect(call.detail).toEqual({ program_id: 11 });
  });

  it("2nd-cycle applied CR: re-pushing unchanged v1 creates no second CR, editing to v2 creates CR #2", async () => {
    const guid = "ind-2nd-cycle";
    const v1 = individualPair({ guid, firstName: "Amina", lastName: "One" });
    v1.modified.version = 1;
    const { store, metadata } = makeEventStore();
    const applier = makeApplierService([v1]);

    // Cycle 1: push v1 -> CR #1 pending
    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({ reference: "CR/2026/00101", status: "draft" }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({ reference: "CR/2026/00101", status: "pending", submittedDate: "2026-05-15T00:00:00.000Z" }),
    );

    const cfg: ExternalSyncConfig = {
      type: "openspp-v2-adapter",
      url: "https://openspp.example.org",
      adapterConfig: {
        clientId: "cid",
        clientSecret: "csec",
        submitVia: "change-request",
        maxRetries: 0,
      },
    };
    const adapter = new OpenSppV2SyncAdapter(store, applier, cfg);
    const push1 = await adapter.pushData();
    expect(push1.pushed).toBe(1);
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(1);

    // Pull marks CR #1 as applied
    mockV2ClientImplementation.searchIndividuals.mockResolvedValue({ data: [], total: 0 });
    mockV2ClientImplementation.searchGroups.mockResolvedValue({ data: [], total: 0 });
    mockV2ClientImplementation.getChangeRequest.mockResolvedValueOnce(
      crResponse({ reference: "CR/2026/00101", status: "applied", appliedDate: "2026-05-15T01:00:00.000Z" }),
    );
    await adapter.pullData();
    const afterPull = readStoredCR(metadata, guid);
    expect(afterPull?.status).toBe("applied");

    // Re-push same v1 -> NO second CR created
    const push1Repeat = await adapter.pushData();
    expect(push1Repeat.failed).toBe(0);
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(1);

    // Edit entity to v2 after pull ingested the created registrant -> Push
    // v2 creates an UPDATE CR (edit_individual) pointed at the bound id.
    const v2 = individualPair({
      guid,
      externalId: "openspp-ind-2nd-cycle",
      firstName: "Amina",
      lastName: "Two",
    });
    v2.modified.version = 2;
    const mockEntityStore = applier.getEntityStore() as unknown as {
      getModifiedEntitiesSince: jest.Mock;
    };
    mockEntityStore.getModifiedEntitiesSince.mockResolvedValue([v2]);
    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00102",
        status: "draft",
        requestType: { code: "edit_individual" },
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00102",
        status: "pending",
        submittedDate: "2026-05-15T02:00:00.000Z",
        requestType: { code: "edit_individual" },
      }),
    );

    const push2 = await adapter.pushData();
    expect(push2.pushed).toBe(1);
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(2);
    const secondCR = mockV2ClientImplementation.createChangeRequest.mock.calls[1][0] as ChangeRequestCreate;
    expect(secondCR.requestType.code).toBe("edit_individual");
    expect(secondCR.registrant).toMatchObject({ value: "openspp-ind-2nd-cycle" });
    expect(secondCR.registrant.system).not.toBe("datacollect:guid");
    const storedV2 = readStoredCR(metadata, guid);
    expect(storedV2?.reference).toBe("CR/2026/00102");
    expect(storedV2?.status).toBe("pending");
    expect(storedV2?.entityVersion).toBe(2);
  });

  it("applied create CR before entity ingestion: defers follow-up CR until registrant is bound", async () => {
    const guid = "ind-unbound-followup";
    const v1 = individualPair({ guid, firstName: "Amina", lastName: "One" });
    v1.modified.version = 1;
    const { store, metadata } = makeEventStore();
    const applier = makeApplierService([v1]);
    const cfg: ExternalSyncConfig = {
      type: "openspp-v2-adapter",
      url: "https://openspp.example.org",
      adapterConfig: {
        clientId: "cid",
        clientSecret: "csec",
        submitVia: "change-request",
        maxRetries: 0,
      },
    };
    const adapter = new OpenSppV2SyncAdapter(store, applier, cfg);

    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00210",
        status: "draft",
        requestType: { code: "add_individual" },
        registrant: { system: "datacollect:guid", value: guid },
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00210",
        status: "pending",
        submittedDate: "2026-05-15T00:00:00.000Z",
        requestType: { code: "add_individual" },
        registrant: { system: "datacollect:guid", value: guid },
      }),
    );
    await adapter.pushData();
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(1);

    // Operator applies between entity search and status polling: the pull
    // sees the CR applied while the local entity is still unbound.
    mockV2ClientImplementation.searchIndividuals.mockResolvedValue({ data: [], total: 0 });
    mockV2ClientImplementation.getChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00210",
        status: "applied",
        appliedDate: "2026-05-15T01:00:00.000Z",
        requestType: { code: "add_individual" },
        registrant: { system: "datacollect:guid", value: guid },
      }),
    );
    await adapter.pullData();
    expect(readStoredCR(metadata, guid)?.status).toBe("applied");

    const mockEntityStore = applier.getEntityStore() as unknown as {
      getModifiedEntitiesSince: jest.Mock;
      getEntity: jest.Mock;
    };
    const v2 = individualPair({ guid, firstName: "Amina", lastName: "Two" });
    v2.modified.version = 2;
    mockEntityStore.getModifiedEntitiesSince.mockResolvedValue([v2]);
    mockEntityStore.getEntity.mockResolvedValue(v2);

    // Local edit while unbound must NOT emit a second add_individual CR and
    // must NOT advance the push watermark past the edit.
    mockV2ClientImplementation.createChangeRequest.mockClear();
    mockV2ClientImplementation.submitChangeRequest.mockClear();
    store.setLastPushExternalSyncTimestamp.mockClear();
    const deferred = await adapter.pushData();
    expect(deferred.failed).toBe(1);
    expect(deferred.errors[0].code).toBe("CR_REGISTRANT_UNBOUND");
    expect(mockV2ClientImplementation.createChangeRequest).not.toHaveBeenCalled();
    expect(store.setLastPushExternalSyncTimestamp).not.toHaveBeenCalled();

    // Pull ingestion binds the created registrant; the deferred edit now
    // pushes as an update CR against the bound identifier.
    const boundV2 = individualPair({
      guid,
      externalId: "openspp-ind-unbound-followup",
      firstName: "Amina",
      lastName: "Two",
    });
    boundV2.modified.version = 2;
    mockEntityStore.getModifiedEntitiesSince.mockResolvedValue([boundV2]);
    mockEntityStore.getEntity.mockResolvedValue(boundV2);
    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00211",
        status: "draft",
        requestType: { code: "edit_individual" },
      }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00211",
        status: "pending",
        submittedDate: "2026-05-15T02:00:00.000Z",
        requestType: { code: "edit_individual" },
      }),
    );

    const pushed = await adapter.pushData();
    expect(pushed.failed).toBe(0);
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(1);
    const followUp = mockV2ClientImplementation.createChangeRequest.mock.calls[0][0] as ChangeRequestCreate;
    expect(followUp.requestType.code).toBe("edit_individual");
    expect(followUp.registrant).toMatchObject({ value: "openspp-ind-unbound-followup" });
    expect(followUp.registrant.system).not.toBe("datacollect:guid");
  });

  it("applied create CR poll resolves and persists created registrant identifier from remote resource", async () => {
    const guid = "ind-resolve-applied";
    const v1 = individualPair({ guid, firstName: "Amina", lastName: "One" });
    const { store, metadata } = makeEventStore({
      [`cr:${guid}`]: JSON.stringify({
        reference: "CR/2026/00220",
        status: "pending",
        submittedAt: "2026-05-15T00:00:00.000Z",
        entityVersion: 1,
      } as CRRecord),
    });
    const applier = makeApplierService([v1]);
    const cfg: ExternalSyncConfig = {
      type: "openspp-v2-adapter",
      url: "https://openspp.example.org",
      adapterConfig: {
        clientId: "cid",
        clientSecret: "csec",
        submitVia: "change-request",
        maxRetries: 0,
      },
    };
    const adapter = new OpenSppV2SyncAdapter(store, applier, cfg);

    mockV2ClientImplementation.getChangeRequest.mockResolvedValueOnce(
      crResponse({
        reference: "CR/2026/00220",
        status: "applied",
        appliedDate: "2026-05-15T01:00:00.000Z",
        requestType: { code: "add_individual" },
        registrant: { system: "datacollect:guid", value: guid },
      }),
    );
    mockV2ClientImplementation.getIndividual.mockResolvedValueOnce({
      type: "Individual",
      identifier: [
        { system: "urn:openspp:vocab:id-type#system_id", value: "openspp-issued-id" },
      ],
    } as never);

    await adapter.pullData();

    expect(readStoredCR(metadata, guid)?.status).toBe("applied");
    const mockEntityStore = applier.getEntityStore() as unknown as {
      saveEntity: jest.Mock;
    };
    expect(mockEntityStore.saveEntity).toHaveBeenCalled();
    const saved = mockEntityStore.saveEntity.mock.calls[0][1] as {
      externalId?: string;
      data: Record<string, unknown>;
    };
    expect(saved.externalId).toBe("openspp-issued-id");
    expect(saved.data.externalId).toBe("openspp-issued-id");
  });

  it("healthCheck probes remote OpenSPP V2 endpoint and reports healthy/unhealthy accurately", async () => {
    const { store } = makeEventStore();
    const applier = makeApplierService([]);
    const cfg: ExternalSyncConfig = {
      type: "openspp-v2-adapter",
      url: "https://openspp.example.org",
      adapterConfig: {
        clientId: "cid",
        clientSecret: "csec",
        submitVia: "change-request",
        maxRetries: 0,
      },
    };
    const adapter = new OpenSppV2SyncAdapter(store, applier, cfg);

    mockV2ClientImplementation.searchIndividuals.mockResolvedValueOnce({ data: [], total: 0 });
    const ok = await adapter.healthCheck();
    expect(ok.healthy).toBe(true);
    expect(typeof ok.latency).toBe("number");
    expect(mockV2ClientImplementation.searchIndividuals).toHaveBeenCalledWith({ _count: "1" });

    mockV2ClientImplementation.searchIndividuals.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const fail = await adapter.healthCheck();
    expect(fail.healthy).toBe(false);
    expect(fail.message).toContain("ECONNREFUSED");
  });

  it("supports top-level externalSync.submitVia fallback", async () => {
    const guid = "ind-top-level-submitvia";
    const { store } = makeEventStore();
    const applier = makeApplierService([individualPair({ guid, firstName: "Top", lastName: "Level" })]);
    mockV2ClientImplementation.createChangeRequest.mockResolvedValueOnce(
      crResponse({ reference: "CR/2026/00201", status: "draft" }),
    );
    mockV2ClientImplementation.submitChangeRequest.mockResolvedValueOnce(
      crResponse({ reference: "CR/2026/00201", status: "pending" }),
    );

    const topLevelConfig = {
      type: "openspp-v2-adapter",
      url: "https://openspp.example.org",
      adapterConfig: {
        clientId: "cid",
        clientSecret: "csec",
      },
      submitVia: "change-request",
    } as unknown as ExternalSyncConfig;

    const adapter = new OpenSppV2SyncAdapter(store, applier, topLevelConfig);
    const result = await adapter.pushData();
    expect(result.pushed).toBe(1);
    expect(mockV2ClientImplementation.createChangeRequest).toHaveBeenCalledTimes(1);
  });
});
