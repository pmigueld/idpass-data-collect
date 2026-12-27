# ID PASS DataCollect — Mock Registry Adapter

> Reference V2 HTTP sync adapter for the DataCollect mock registry server

[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6+-blue.svg)](https://www.typescriptlang.org/)

## Overview

`@idpass/adapter-mock` implements `ExternalSyncAdapterV2` against the Python mock registry server at [`examples/mock-server`](../../examples/mock-server) in this monorepo.

It exists to:

1. **Exercise the DC V2 external sync contract end to end** without depending on OpenSPP or another third-party system.
2. **Serve as a reference implementation** for teams writing their own adapter — the code walks through the full lifecycle (OAuth2 client credentials, pagination, identifier resolution, optimistic-concurrency PATCH, stale-entity filtering, and push watermark management).
3. **Keep release testing unblocked** when external partners are unavailable.

Previous in-process mock implementations (`MockSyncAdapter`, `MockSyncAdapterV2`) have been removed. Tests that previously exercised those should now either run a real mock server instance or use the lighter-weight in-memory stubs in `@idpass/data-collect-core/testing`.

## Installation

This package is published to GitHub Packages:

```bash
pnpm add @idpass/adapter-mock --registry=https://npm.pkg.github.com
```

## Configuration

The adapter is registered under the type `"mock"`:

```json
{
  "externalSync": {
    "type": "mock",
    "url": "http://localhost:9999",
    "adapterConfig": {
      "clientId": "mock-client",
      "clientSecret": "mock-secret",
      "identifierScheme": "urn:mock:vocab:id-type",
      "dcIdentifierType": "dc_guid"
    }
  }
}
```

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `url` | yes | — | Base URL of the mock registry server |
| `clientId` | yes | `mock-client` | OAuth2 client ID |
| `clientSecret` | yes | — | OAuth2 client secret |
| `identifierScheme` | no | `urn:mock:vocab:id-type` | Scheme URI for identifiers that DataCollect sends |
| `dcIdentifierType` | no | `dc_guid` | Identifier type that carries the DataCollect GUID on registry records. `system_id` is reserved for the registry |
| `useJsonLd` | no | `false` | Ask for `application/ld+json` responses |
| `fieldMappings` | no | — | Object of registry field name to form field name, for forms that use other names |
| `timeout` | no | `30000` | HTTP timeout in milliseconds |

## Protocol summary

- **Auth** — `POST /oauth/token` with `{grant_type, client_id, client_secret}`; JWT is cached in memory and refreshed from the `exp` claim.
- **Pull** — `GET /v1/persons`, `/v1/groups` and `/v1/enrollments` with `updated_since`, transformed to `FormSubmission` and applied through `EventApplierService.submitForm`. A group's members travel inside the group's own event, so clients can replay events in any page split.
- **Pull position** — one cursor per feed, in the registry's own time. A cursor stops before a record that failed, so that record is read again. The adapter sets `managesPullCursor`, so `ExternalSyncManager` neither passes nor stores a pull time.
- **Push** — new entities are POSTed, changed ones PATCHed with `If-Match: <updated_at>`. Identifiers, identity documents and group members follow, and only the ones the registry does not hold yet are sent.
- **Sync state** — `EntityDoc.externalSync` records which entity version the registry holds. It is set after the last write for an entity, to the version that was sent. An edit saved during the push stays pending.
- **Conflicts** — if both sides changed, the later change wins, including a group's members.
- **Lost responses** — group members that were sent but not confirmed are remembered, so that a later sync can tell our own write from somebody else's. Four limits remain:
  - After a lost response to an addition, the adapter cannot tell "never arrived" from "removed by a registry user". It sends the member again.
  - A member that a registry user adds again wins over an unconfirmed change of ours only if the registry supplies a full `joined_at` timestamp. If it is missing or holds only a date, our removal stands.
  - If the registry clock runs ahead of the devices by more than the time between adding and removing a member, an unconfirmed addition can come back after it is removed.
  - If an addition never arrived, a registry user then adds the same member, and a removal made offline is uploaded after that, the member is removed on both sides.
- **Watermark** — `lastPushExternalSyncTimestamp` moves to the start of the push, and only if nothing failed or has to wait.

A push reports these cases in `errors` without counting them as failed:

| Code | Meaning | Tried again |
|------|---------|-------------|
| `PUSH_STALE` | The registry record changed during the push (412) | next sync |
| `PUSH_WAITING_FOR_MEMBERS` | Some group members are not in the registry yet | next sync |
| `PUSH_WAITING_FOR_BENEFICIARY` | The enrollment's person or group is not in the registry yet | next sync |
| `PUSH_CONFLICT` | The registry refused the record (409) | after the next edit |
| `PUSH_DOCUMENT_INCOMPLETE` | An identity document has no type or no identifier. The rest of the person was sent | after the next edit |

## Running against the mock server

```bash
# Terminal 1 — start the reference server
cd examples/mock-server
uv run python -m mock_server

# Terminal 2 — run a DC backend that points at it
cd packages/backend
pnpm dev
```

Create an app config with the external sync block shown above. The backend's sync routes will delegate to this adapter.

## Contributing

See the main project [Contributing Guide](../../CONTRIBUTING.md) for development setup and guidelines.

## License

Licensed under the Apache License 2.0. See [LICENSE](../../LICENSE) for details.
