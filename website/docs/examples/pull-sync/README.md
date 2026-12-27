# Pull Sync Demo (2-Cycle Walkthrough)

This walkthrough demonstrates an end-to-end **2-cycle external pull sync** on ID PASS DataCollect 2.x using the built-in reference Mock Registry (`examples/mock-server`) and `@idpass/adapter-mock` (`MockRegistrySyncAdapter`).

By the end of this demo you will have verified:

1. **Cycle 1 (Initial Pull):** Seeding the remote registry and pulling 2 households + 5 individuals into DataCollect, then reading the resulting `create-*` events via `GET /api/sync/pull`.
2. **Remote Update:** Editing a seeded person in the remote registry using optimistic concurrency (`If-Match`).
3. **Cycle 2 (Incremental Pull):** Running a second sync cycle and confirming that:
   - Only the modified record is fetched incrementally (`updated_since`).
   - The same `externalId` stays **one entity** in DataCollect (no duplicates, total count remains `7`).
   - The updated field appears in DataCollect and `GET /api/sync/pull?since=...` delivers only the new `update-individual` event as the pull watermark advances.

---

## Prerequisites & Architecture

### Prerequisites

- Docker (or Podman) with Compose v2
- `pnpm`, `curl`, and `jq`
- A local `.env` file in `docker/.env` (copy from `docker/.env.example` if you have not already)

### Architecture

```mermaid
flowchart LR
    MR["mock-registry\n(http://localhost:9999)\nGET /v1/persons?updated_since=\nGET /v1/groups?updated_since="]
    AD["MockRegistrySyncAdapter\n(@idpass/adapter-mock)\nExternalSyncAdapterV2"]
    BE["sync-server\n(http://localhost:3000)\nEventApplierService -> EntityStore"]
    UI["Admin UI (:5173)\n& Client Pull API\nGET /api/sync/pull?since="]

    MR -->|"OAuth2 Bearer\nIncremental pull"| AD
    AD -->|"submitForm()\ncreate-* / update-*"| BE
    BE -->|"Entities & Events\n(watermark advances)"| UI
```

---

## Step 1 — Start the Stack & Seed

Start the DataCollect dev stack with the `mock` profile enabled so `mock-registry` runs alongside `postgres`, `sync-server`, and `admin-ui`:

```bash
docker compose -f docker/docker-compose.dev.yaml --profile mock up -d
```

Once `sync-server` (`http://localhost:3000/health`) and `mock-registry` (`http://localhost:9999/health`) are healthy, run the seed script:

```bash
pnpm seed
```

When `mock-registry` is reachable, `pnpm seed` automatically:
- Seeds `mock-registry` with **2 households** (`Lovelace Household`, `Turing Household`) and **5 individuals** (`Ada Lovelace`, `Alan Turing`, `Grace Hopper`, `Byron Lovelace`, `Joan Clarke`).
- Uploads the `demo-mock-registry` program configuration (`scripts/seed-mock-registry.json`) wired to `http://mock-registry:9999` with OAuth2 client credentials (`mock-client` / `mock-secret`).

You can verify the remote registry UI at `http://localhost:9999` (login: `admin` / `admin`) and the DataCollect Admin UI at `http://localhost:5173` (default admin login: `admin@datacollect.lan` / `Correct horse battery staple 42!`).

---

## Step 2 — Cycle 1 (Initial Pull Sync)

### Option A: Trigger via Admin UI

1. Open the Admin UI at `http://localhost:5173` and sign in.
2. Open the **Demo Mock Registry Sync** (`demo-mock-registry`) program.
3. Click **Trigger Sync** to start Cycle 1.

### Option B: Trigger via API (`curl`)

Authenticate against `sync-server`:

```bash
BACKEND_URL="http://localhost:3000"
TOKEN=$(curl -s -X POST "$BACKEND_URL/api/users/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@datacollect.lan","password":"Correct horse battery staple 42!"}' \
  | jq -r '.token')
```

Trigger an external sync job for `demo-mock-registry`:

```bash
JOB_ID=$(curl -s -X POST "$BACKEND_URL/api/sync/external" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"configId":"demo-mock-registry"}' \
  | jq -r '.jobId')

echo "Cycle 1 jobId: $JOB_ID"
```

Poll the job until `status` is `success`:

```bash
curl -s "$BACKEND_URL/api/sync/external/$JOB_ID" \
  -H "Authorization: Bearer $TOKEN" | jq '{status, phase, pulled, pushed, failed, skipped}'
```

Expected result: `status: "success"`, `pulled: 7` (5 individuals + 2 households), `failed: 0`.

### Inspect Pulled Entities & Client Pull Stream

Check the entity count in DataCollect:

```bash
curl -s "$BACKEND_URL/api/entities/count?configId=demo-mock-registry" \
  -H "Authorization: Bearer $TOKEN" | jq
# { "count": 7 }
```

Pull the event stream from epoch as a client would, and record the latest event timestamp as your client watermark:

```bash
PULL_1=$(curl -s "$BACKEND_URL/api/sync/pull?configId=demo-mock-registry&since=1970-01-01T00:00:00.000Z" \
  -H "Authorization: Bearer $TOKEN")

echo "$PULL_1" | jq '{eventCount: (.events | length), types: ([.events[].type] | unique), nextCursor}'
WATERMARK=$(echo "$PULL_1" | jq -r '[.events[].timestamp] | max')
echo "Cycle 1 watermark: $WATERMARK"
```

Note that `GET /api/sync/pull` paginates at 10 events per page via `nextCursor`. When more than 10 events exist, follow `nextCursor` as the next `since` value until `nextCursor` is `null` (as `scripts/demo-pull-sync.sh` does).

Internally, `ExternalSyncManager` also advances `lastPullExternalSyncTimestamp` in the backend `EventStore` so the next external sync passes `?updated_since=<lastPullExternalSyncTimestamp>` to `mock-registry`.

---

## Step 3 — Update a Record in the Remote Registry

### Option A: Edit via Mock Registry UI

1. Open `http://localhost:9999` and sign in (`admin` / `admin`).
2. Open **Persons** -> **Ada Lovelace** and change her family name (for example to `Lovelace-Byron`), then save.

### Option B: Edit via API (`PATCH /v1/persons/{uuid}` with `If-Match`)

Obtain an OAuth2 token from `mock-registry`:

```bash
MOCK_URL="http://localhost:9999"
MOCK_TOKEN=$(curl -s -X POST "$MOCK_URL/oauth/token" \
  -d grant_type=client_credentials \
  -d client_id=mock-client \
  -d client_secret=mock-secret | jq -r '.access_token')
```

Fetch Ada Lovelace's `uuid` and current `updated_at` (used as the `If-Match` concurrency token):

```bash
PERSON_JSON=$(curl -s "$MOCK_URL/v1/persons?search=Ada" \
  -H "Authorization: Bearer $MOCK_TOKEN" | jq '.items[0]')

PERSON_UUID=$(echo "$PERSON_JSON" | jq -r '.uuid')
PERSON_ETAG=$(echo "$PERSON_JSON" | jq -r '.updated_at')
```

Apply the remote update with `If-Match`:

```bash
curl -s -X PATCH "$MOCK_URL/v1/persons/$PERSON_UUID" \
  -H "Authorization: Bearer $MOCK_TOKEN" \
  -H "Content-Type: application/json" \
  -H "If-Match: $PERSON_ETAG" \
  -d '{"family_name":"Lovelace-Byron"}' | jq '{uuid, given_name, family_name, updated_at}'
```

---

## Step 4 — Cycle 2 (Incremental Pull Sync)

Trigger a second external sync (`POST /api/sync/external` returns `202 Accepted` and runs asynchronously):

```bash
JOB_ID_2=$(curl -s -X POST "$BACKEND_URL/api/sync/external" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"configId":"demo-mock-registry"}' \
  | jq -r '.jobId')

echo "Cycle 2 jobId: $JOB_ID_2"
```

Poll the job until `status` is `success`:

```bash
curl -s "$BACKEND_URL/api/sync/external/$JOB_ID_2" \
  -H "Authorization: Bearer $TOKEN" | jq '{status, phase, pulled, pushed, failed, skipped}'
```

Verify the 2-cycle sync invariants:

1. **Incremental fetch:** `pulled: 1` — `MockRegistrySyncAdapter` passed `updated_since` and fetched only the modified person.
2. **No duplicate entities:** Total entity count is still `7` (same `externalId` updated the existing entity in place):

   ```bash
   curl -s "$BACKEND_URL/api/entities/count?configId=demo-mock-registry" \
     -H "Authorization: Bearer $TOKEN" | jq
   # { "count": 7 }
   ```

3. **Updated field propagated:** Inspect the entity in DataCollect:

   ```bash
   curl -s "$BACKEND_URL/api/entities?configId=demo-mock-registry" \
     -H "Authorization: Bearer $TOKEN" \
     | jq --arg ext "$PERSON_UUID" '.[] | select(.data.externalId == $ext) | {guid, name, lastName: .data.lastName, externalId: .data.externalId}'
   ```

4. **Client pull watermark advances:** Query `GET /api/sync/pull` with the Cycle 1 `$WATERMARK`:

   ```bash
   curl -s "$BACKEND_URL/api/sync/pull?configId=demo-mock-registry&since=$WATERMARK" \
     -H "Authorization: Bearer $TOKEN" \
     | jq '{eventCount: (.events | length), events: [.events[] | {type, entityGuid, name: .data.name, timestamp}]}'
   ```

   Only the new `update-individual` event is returned, and its timestamp is strictly greater than `$WATERMARK`.

---

## Step 5 — Automated Run

You can run the entire 2-cycle verification automatically against a running local stack with:

```bash
./scripts/demo-pull-sync.sh
```

Environment variables supported by the script (all optional):

| Variable | Default | Purpose |
|---|---|---|
| `BACKEND_URL` | `http://localhost:3000` | DataCollect `sync-server` base URL |
| `MOCK_REGISTRY_URL` | `http://localhost:9999` | Mock Registry base URL |
| `CONFIG_ID` | `demo-mock-registry` | Program configuration ID |
| `ADMIN_EMAIL` | `admin@datacollect.lan` (or `docker/.env`) | DataCollect admin email |
| `ADMIN_PASSWORD` | `Correct horse battery staple 42!` (or `docker/.env`) | DataCollect admin password |
| `MOCK_OAUTH_CLIENT_ID` | `mock-client` (or `docker/.env`) | Mock Registry OAuth2 client ID |
| `MOCK_OAUTH_CLIENT_SECRET` | `mock-secret` (or `docker/.env`) | Mock Registry OAuth2 client secret |
