#!/usr/bin/env bash
set -euo pipefail

# End-to-end 2-cycle pull sync demo against the local DataCollect backend and
# reference Mock Registry server (examples/mock-server).
#
# Prerequisites:
#   docker compose -f docker/docker-compose.dev.yaml --profile mock up -d
#   pnpm seed
#
# Usage:
#   ./scripts/demo-pull-sync.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER_ENV_FILE="$SCRIPT_DIR/../docker/.env"

read_docker_env() {
  local key="$1"
  [ -f "$DOCKER_ENV_FILE" ] || return 0
  awk -F= -v k="$key" '
    $1 == k {
      sub(/^[^=]*=/, "")
      sub(/[[:space:]]+#.*$/, "")
      sub(/[[:space:]]+$/, "")
      gsub(/^["'\'']|["'\'']$/, "")
      print
      exit
    }
  ' "$DOCKER_ENV_FILE"
}

BACKEND_URL="${BACKEND_URL:-http://localhost:3000}"
MOCK_REGISTRY_URL="${MOCK_REGISTRY_URL:-http://localhost:9999}"
CONFIG_ID="${CONFIG_ID:-demo-mock-registry}"

ADMIN_EMAIL="${ADMIN_EMAIL:-$(read_docker_env ADMIN_EMAIL)}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@datacollect.lan}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-$(read_docker_env ADMIN_PASSWORD)}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-Correct horse battery staple 42!}"

MOCK_OAUTH_CLIENT_ID="${MOCK_OAUTH_CLIENT_ID:-$(read_docker_env MOCK_OAUTH_CLIENT_ID)}"
MOCK_OAUTH_CLIENT_ID="${MOCK_OAUTH_CLIENT_ID:-mock-client}"
MOCK_OAUTH_CLIENT_SECRET="${MOCK_OAUTH_CLIENT_SECRET:-$(read_docker_env MOCK_OAUTH_CLIENT_SECRET)}"
MOCK_OAUTH_CLIENT_SECRET="${MOCK_OAUTH_CLIENT_SECRET:-mock-secret}"

log() { echo "[demo-pull-sync] $*"; }
fail() { echo "[demo-pull-sync] ERROR: $*" >&2; exit 1; }

# --- Prerequisites ---

if ! command -v curl >/dev/null 2>&1; then
  fail "curl is required but not installed."
fi

if ! command -v jq >/dev/null 2>&1; then
  fail "jq is required but not installed."
fi

# --- Health checks ---

log "Checking sync-server at $BACKEND_URL/health ..."
BACKEND_HEALTH=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$BACKEND_URL/health" 2>/dev/null || echo "000")
if [ "$BACKEND_HEALTH" != "200" ]; then
  fail "sync-server is not reachable at $BACKEND_URL (HTTP $BACKEND_HEALTH). Start it with: docker compose -f docker/docker-compose.dev.yaml --profile mock up -d"
fi

log "Checking mock-registry at $MOCK_REGISTRY_URL/health ..."
MOCK_HEALTH=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$MOCK_REGISTRY_URL/health" 2>/dev/null || echo "000")
if [ "$MOCK_HEALTH" != "200" ]; then
  fail "mock-registry is not reachable at $MOCK_REGISTRY_URL (HTTP $MOCK_HEALTH). Start it with: docker compose -f docker/docker-compose.dev.yaml --profile mock up -d"
fi

# --- Authenticate ---

log "Authenticating against sync-server as $ADMIN_EMAIL ..."
LOGIN_RESP=$(curl -s -w "\n%{http_code}" -X POST "$BACKEND_URL/api/users/login" \
  -H "Content-Type: application/json" \
  -d "$(jq -nc --arg email "$ADMIN_EMAIL" --arg password "$ADMIN_PASSWORD" '{email: $email, password: $password}')")
LOGIN_CODE=$(echo "$LOGIN_RESP" | tail -n 1)
LOGIN_BODY=$(echo "$LOGIN_RESP" | sed '$d')
if [ "$LOGIN_CODE" != "200" ]; then
  fail "Backend login failed (HTTP $LOGIN_CODE). Check ADMIN_EMAIL/ADMIN_PASSWORD. Response: $LOGIN_BODY"
fi
DC_TOKEN=$(echo "$LOGIN_BODY" | jq -r '.token // empty')
[ -n "$DC_TOKEN" ] || fail "Could not extract JWT token from login response."

log "Verifying program config '$CONFIG_ID' exists ..."
CFG_CODE=$(curl -s -o /dev/null -w "%{http_code}" "$BACKEND_URL/api/apps/$CONFIG_ID" \
  -H "Authorization: Bearer $DC_TOKEN")
if [ "$CFG_CODE" != "200" ]; then
  fail "Config '$CONFIG_ID' not found (HTTP $CFG_CODE). Run 'pnpm seed' first."
fi

log "Authenticating against mock-registry (client_id=$MOCK_OAUTH_CLIENT_ID) ..."
MOCK_TOKEN_RESP=$(curl -s -w "\n%{http_code}" -X POST "$MOCK_REGISTRY_URL/oauth/token" \
  --data-urlencode "grant_type=client_credentials" \
  --data-urlencode "client_id=$MOCK_OAUTH_CLIENT_ID" \
  --data-urlencode "client_secret=$MOCK_OAUTH_CLIENT_SECRET")
MOCK_TOKEN_CODE=$(echo "$MOCK_TOKEN_RESP" | tail -n 1)
MOCK_TOKEN_BODY=$(echo "$MOCK_TOKEN_RESP" | sed '$d')
if [ "$MOCK_TOKEN_CODE" != "200" ]; then
  fail "Mock registry OAuth2 token request failed (HTTP $MOCK_TOKEN_CODE). Check MOCK_OAUTH_CLIENT_ID/MOCK_OAUTH_CLIENT_SECRET. Response: $MOCK_TOKEN_BODY"
fi
MOCK_TOKEN=$(echo "$MOCK_TOKEN_BODY" | jq -r '.access_token // empty')
[ -n "$MOCK_TOKEN" ] || fail "Could not extract access_token from mock-registry response."

# Helper: trigger external sync and poll until terminal status
trigger_and_wait_sync() {
  local label="$1"
  local trigger_resp trigger_code trigger_body job_id
  trigger_resp=$(curl -s -w "\n%{http_code}" -X POST "$BACKEND_URL/api/sync/external" \
    -H "Authorization: Bearer $DC_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(jq -nc --arg cid "$CONFIG_ID" '{configId: $cid}')")
  trigger_code=$(echo "$trigger_resp" | tail -n 1)
  trigger_body=$(echo "$trigger_resp" | sed '$d')
  if [ "$trigger_code" != "202" ] && [ "$trigger_code" != "200" ]; then
    fail "$label: POST /api/sync/external failed (HTTP $trigger_code): $trigger_body"
  fi
  job_id=$(echo "$trigger_body" | jq -r '.jobId // empty')
  [ -n "$job_id" ] || fail "$label: missing jobId in response: $trigger_body"

  local attempt=0 max_attempts=60 job_json status
  while [ "$attempt" -lt "$max_attempts" ]; do
    job_json=$(curl -s "$BACKEND_URL/api/sync/external/$job_id" \
      -H "Authorization: Bearer $DC_TOKEN")
    status=$(echo "$job_json" | jq -r '.status // empty')
    if [ "$status" = "success" ] || [ "$status" = "partial" ] || [ "$status" = "failed" ]; then
      echo "$job_json"
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  fail "$label: sync job $job_id timed out after ${max_attempts}s"
}

# Helper: paginate GET /api/sync/pull following nextCursor until null and
# output a single JSON array containing all pulled events.
pull_all_events_since() {
  local cursor="$1"
  local all_events="[]"
  local page=0 max_pages=100
  while [ "$page" -lt "$max_pages" ]; do
    local resp code body page_events next_cursor
    resp=$(curl -sG -w "\n%{http_code}" "$BACKEND_URL/api/sync/pull" \
      -H "Authorization: Bearer $DC_TOKEN" \
      --data-urlencode "configId=$CONFIG_ID" \
      --data-urlencode "since=$cursor")
    code=$(echo "$resp" | tail -n 1)
    body=$(echo "$resp" | sed '$d')
    if [ "$code" != "200" ]; then
      fail "GET /api/sync/pull failed (HTTP $code): $body"
    fi
    page_events=$(echo "$body" | jq '.events // []')
    all_events=$(jq -nc --argjson a "$all_events" --argjson b "$page_events" '$a + $b')
    next_cursor=$(echo "$body" | jq -r '.nextCursor // empty')
    if [ -z "$next_cursor" ] || [ "$next_cursor" = "$cursor" ]; then
      break
    fi
    cursor="$next_cursor"
    page=$((page + 1))
  done
  echo "$all_events"
}

# --- Cycle 1: Initial Pull Sync ---

log "=== Cycle 1: Triggering initial external pull sync ==="
CYCLE1_JOB=$(trigger_and_wait_sync "Cycle 1")
CYCLE1_STATUS=$(echo "$CYCLE1_JOB" | jq -r '.status')
CYCLE1_PULLED=$(echo "$CYCLE1_JOB" | jq -r '.pulled // 0')
CYCLE1_FAILED=$(echo "$CYCLE1_JOB" | jq -r '.failed // 0')
log "Cycle 1 completed: status=$CYCLE1_STATUS pulled=$CYCLE1_PULLED failed=$CYCLE1_FAILED"
if [ "$CYCLE1_STATUS" != "success" ] || [ "$CYCLE1_FAILED" != "0" ]; then
  fail "Cycle 1 did not succeed cleanly: $CYCLE1_JOB"
fi

COUNT_AFTER_C1=$(curl -s "$BACKEND_URL/api/entities/count?configId=$CONFIG_ID" \
  -H "Authorization: Bearer $DC_TOKEN" | jq -r '.count')
log "Entity count after Cycle 1: $COUNT_AFTER_C1"
if [ "$COUNT_AFTER_C1" -lt 1 ]; then
  fail "Expected at least 1 entity after Cycle 1, got $COUNT_AFTER_C1"
fi

# Capture client pull watermark after Cycle 1 (following nextCursor pagination)
PULL_C1_EVENTS=$(pull_all_events_since "1970-01-01T00:00:00.000Z")
WATERMARK_C1=$(echo "$PULL_C1_EVENTS" | jq -r '[.[].timestamp] | max // empty')
[ -n "$WATERMARK_C1" ] || fail "No events returned by GET /api/sync/pull after Cycle 1."
log "Cycle 1 client pull watermark: $WATERMARK_C1 ($(echo "$PULL_C1_EVENTS" | jq 'length') events)"

# --- Remote Edit in Mock Registry ---

log "=== Editing one person in mock-registry ==="
PERSON_JSON=$(curl -s "$MOCK_REGISTRY_URL/v1/persons?limit=1" \
  -H "Authorization: Bearer $MOCK_TOKEN" | jq '.items[0]')
PERSON_UUID=$(echo "$PERSON_JSON" | jq -r '.uuid // empty')
PERSON_ETAG=$(echo "$PERSON_JSON" | jq -r '.updated_at // empty')
PERSON_GIVEN=$(echo "$PERSON_JSON" | jq -r '.given_name // "Demo"')
[ -n "$PERSON_UUID" ] && [ -n "$PERSON_ETAG" ] || fail "No seeded persons found in mock-registry. Run 'pnpm seed' first."

NEW_FAMILY_NAME="DemoUpdated-$(date +%s)"
log "PATCHing person $PERSON_UUID ($PERSON_GIVEN) -> family_name='$NEW_FAMILY_NAME' with If-Match: $PERSON_ETAG"
PATCH_RESP=$(curl -s -w "\n%{http_code}" -X PATCH "$MOCK_REGISTRY_URL/v1/persons/$PERSON_UUID" \
  -H "Authorization: Bearer $MOCK_TOKEN" \
  -H "Content-Type: application/json" \
  -H "If-Match: $PERSON_ETAG" \
  -d "$(jq -nc --arg fn "$NEW_FAMILY_NAME" '{family_name: $fn}')")
PATCH_CODE=$(echo "$PATCH_RESP" | tail -n 1)
PATCH_BODY=$(echo "$PATCH_RESP" | sed '$d')
if [ "$PATCH_CODE" != "200" ]; then
  fail "PATCH /v1/persons/$PERSON_UUID failed (HTTP $PATCH_CODE): $PATCH_BODY"
fi

# --- Cycle 2: Incremental Pull Sync ---

log "=== Cycle 2: Triggering incremental external pull sync ==="
CYCLE2_JOB=$(trigger_and_wait_sync "Cycle 2")
CYCLE2_STATUS=$(echo "$CYCLE2_JOB" | jq -r '.status')
CYCLE2_PULLED=$(echo "$CYCLE2_JOB" | jq -r '.pulled // 0')
CYCLE2_FAILED=$(echo "$CYCLE2_JOB" | jq -r '.failed // 0')
log "Cycle 2 completed: status=$CYCLE2_STATUS pulled=$CYCLE2_PULLED failed=$CYCLE2_FAILED"
if [ "$CYCLE2_STATUS" != "success" ] || [ "$CYCLE2_FAILED" != "0" ]; then
  fail "Cycle 2 did not succeed cleanly: $CYCLE2_JOB"
fi
if [ "$CYCLE2_PULLED" != "1" ]; then
  fail "Expected Cycle 2 incremental pull count to be 1, got $CYCLE2_PULLED (updated_since may not be filtering incrementally)."
fi

# Assertion 1: Entity count stayed constant (same externalId -> one entity, no duplicate)
COUNT_AFTER_C2=$(curl -s "$BACKEND_URL/api/entities/count?configId=$CONFIG_ID" \
  -H "Authorization: Bearer $DC_TOKEN" | jq -r '.count')
log "Entity count after Cycle 2: $COUNT_AFTER_C2"
if [ "$COUNT_AFTER_C2" != "$COUNT_AFTER_C1" ]; then
  fail "Entity count changed from $COUNT_AFTER_C1 to $COUNT_AFTER_C2 (expected no duplicate entity for same externalId)."
fi

# Assertion 2: Updated field propagated to DataCollect
UPDATED_LAST_NAME=$(curl -s "$BACKEND_URL/api/entities?configId=$CONFIG_ID&limit=100" \
  -H "Authorization: Bearer $DC_TOKEN" \
  | jq -r --arg ext "$PERSON_UUID" '.[] | select(.data.externalId == $ext) | .data.lastName // empty')
if [ "$UPDATED_LAST_NAME" != "$NEW_FAMILY_NAME" ]; then
  fail "Expected DataCollect entity (externalId=$PERSON_UUID) lastName='$NEW_FAMILY_NAME', got '$UPDATED_LAST_NAME'."
fi
log "Verified updated field in DataCollect: lastName='$UPDATED_LAST_NAME'"

# Assertion 3: Client pull watermark advanced and delivers the new update-individual event
PULL_C2_EVENTS=$(pull_all_events_since "$WATERMARK_C1")
C2_EVENT_COUNT=$(echo "$PULL_C2_EVENTS" | jq 'length')
WATERMARK_C2=$(echo "$PULL_C2_EVENTS" | jq -r '[.[].timestamp] | max // empty')
if [ "$C2_EVENT_COUNT" -lt 1 ] || [ -z "$WATERMARK_C2" ]; then
  fail "Expected incremental events from GET /api/sync/pull?since=$WATERMARK_C1, got: $PULL_C2_EVENTS"
fi
if [ "$WATERMARK_C2" = "$WATERMARK_C1" ]; then
  fail "Pull watermark did not advance (still $WATERMARK_C1)."
fi
MATCHING_UPDATE_COUNT=$(echo "$PULL_C2_EVENTS" | jq --arg ext "$PERSON_UUID" --arg fn "$NEW_FAMILY_NAME" \
  '[.[] | select(.type == "update-individual" and .data.externalId == $ext and .data.lastName == $fn)] | length')
if [ "$MATCHING_UPDATE_COUNT" -lt 1 ]; then
  fail "Expected an update-individual event for externalId=$PERSON_UUID with lastName='$NEW_FAMILY_NAME' in Cycle 2 pull, got: $PULL_C2_EVENTS"
fi
log "Verified incremental client pull: $C2_EVENT_COUNT event(s) including update-individual for $PERSON_UUID, watermark advanced $WATERMARK_C1 -> $WATERMARK_C2"

log "SUCCESS: 2-cycle pull sync demo passed all assertions."
