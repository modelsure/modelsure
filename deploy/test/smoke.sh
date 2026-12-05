#!/usr/bin/env bash
# End-to-end check of the container image and both compose files, on this machine.
#
#   deploy/test/smoke.sh            (or: make smoke)
#
# Builds modelsure:dev, checks it runs unprivileged, read-only and with no network, then brings up
# compose.yaml and compose.postgres.yaml under their own project names and ports, sends traffic
# to each and checks it lands. Everything it starts is removed at the end, even on failure; the
# image is kept. Safe to run again. Needs Docker with Compose v2, curl and about 3 GB free.
#
# SKIP_BUILD=1 reuses an existing modelsure:dev.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
COMPOSE_DIR="$ROOT/deploy/compose"
IMAGE=${IMAGE:-modelsure:dev}
# Scratch files are mounted into containers, so they live inside the repository: Colima and
# Lima share only the home folder with Docker, and a folder under $TMPDIR would mount empty.
mkdir -p "$ROOT/dist"
WORK=$(mktemp -d "$ROOT/dist/smoke.XXXXXX")
ONE=ms-smoke-one
SPLIT=ms-smoke-split
PORT_ONE=14000
PORT_API=14001
PORT_INGEST=14318

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
pass() { printf '    ok   %s\n' "$*"; }
fail() { printf '    FAIL %s\n' "$*" >&2; exit 1; }

compose() { # compose <project> <file> <args...>
  local project=$1 file=$2
  shift 2
  MODELSURE_IMAGE="$IMAGE" MODELSURE_ENV_FILE="$WORK/env" docker compose --project-name "$project" --project-directory "$COMPOSE_DIR" \
    --env-file "$WORK/env" -f "$COMPOSE_DIR/$file" "$@"
}

# wait_healthy <project> <file> <service...>: until each service reports healthy, or 3 minutes.
wait_healthy() {
  local project=$1 file=$2 service id
  shift 2
  for service in "$@"; do
    for _ in $(seq 90); do
      id=$(compose "$project" "$file" ps -q "$service")
      [[ -n $id && $(docker inspect --format '{{.State.Health.Status}}' "$id") == healthy ]] && break
      sleep 2
    done
    [[ $(docker inspect --format '{{.State.Health.Status}}' "$id") == healthy ]] || {
      compose "$project" "$file" logs --tail 30 "$service" >&2
      fail "$service did not become healthy"
    }
  done
}

cleanup() {
  step "Cleaning up"
  compose "$ONE" compose.yaml down -v --remove-orphans >/dev/null 2>&1 || true
  compose "$SPLIT" compose.postgres.yaml down -v --remove-orphans >/dev/null 2>&1 || true
  docker volume rm ms-smoke-offline >/dev/null 2>&1 || true
  rm -rf "$WORK"
  echo "    removed the smoke-test containers and volumes; kept $IMAGE"
}
trap cleanup EXIT

# One small batch in ModelSure's own format, timestamped now.
batch() {
  local now
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  cat <<JSON
{"requests":[
 {"ts":"$now","workload":"support-replies","model":"gpt-4.1-mini",
  "messages":[{"role":"user","content":"Where is my order?"}],"response":{"content":"It ships tomorrow."},
  "usage":{"input_tokens":12,"output_tokens":5},"latency":{"total_ms":640}},
 {"ts":"$now","workload":"support-replies","model":"gpt-4.1-mini",
  "messages":[{"role":"user","content":"Can I change my address?"}],"response":{"content":"Yes, from your account page."},
  "usage":{"input_tokens":14,"output_tokens":8},"latency":{"total_ms":710}}]}
JSON
}

# send_and_check <project> <file> <service to exec in> <ingest base URL>
send_and_check() {
  local project=$1 file=$2 service=$3 url=$4 key reply
  key=$(compose "$project" "$file" exec -T "$service" modelsure keys create --name smoke 2>/dev/null)
  [[ $key == msk_* ]] || fail "could not create an ingest key"
  pass "created an ingest key (${key:0:12}...)"
  curl -fsS -H "Authorization: Bearer $key" "$url/ingest/v1/ping" | grep '"ok":true' >/dev/null || fail "ping"
  pass "GET /ingest/v1/ping"
  reply=$(curl -fsS -X POST "$url/ingest/v1/requests" -H "Authorization: Bearer $key" \
    -H 'Content-Type: application/json' --data-binary "$(batch)")
  grep -q '"accepted":2' <<<"$reply" || fail "ingest answered: $reply"
  pass "POST /ingest/v1/requests accepted 2"
  compose "$project" "$file" exec -T "$service" modelsure workloads | grep support-replies >/dev/null \
    || fail "workload not listed"
  pass "the workload is listed"
}

# check_app <url> <admin token>
check_app() {
  local url=$1 token=$2
  [[ $(curl -s -o /dev/null -w '%{http_code}' "$url/") == 200 ]] || fail "the app page"
  pass "the app page loads"
  [[ $(curl -s -o /dev/null -w '%{http_code}' "$url/api/v1/capabilities") == 401 ]] \
    || fail "the API answered without a token"
  [[ $(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$url/api/v1/capabilities") == 200 ]] \
    || fail "the API refused the admin token"
  pass "the API needs the admin token and accepts it"
}

step "Checking Docker"
docker info >/dev/null 2>&1 || fail "Docker is not running"
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is not installed"
pass "Docker and Compose are available"

if [[ ${SKIP_BUILD:-0} != 1 ]]; then
  step "Building $IMAGE"
  make -C "$ROOT" image IMAGE="$IMAGE"
fi

step "Checking the image"
[[ $(docker run --rm --entrypoint id "$IMAGE" -u) == 10001 ]] || fail "the image does not run as uid 10001"
pass "runs as uid 10001"
docker run --rm "$IMAGE" --version | grep '^modelsure, version' >/dev/null || fail "modelsure --version"
pass "$(docker run --rm "$IMAGE" --version)"
docker volume create ms-smoke-offline >/dev/null
offline() {
  docker run --rm --network none --read-only --tmpfs /tmp -e MODELSURE_FEED=off \
    -v ms-smoke-offline:/data -v "$WORK:/in:ro" "$IMAGE" "$@"
}
batch | python3 -c 'import json,sys; [print(json.dumps(r)) for r in json.load(sys.stdin)["requests"]]' > "$WORK/traffic.jsonl"
offline db upgrade >/dev/null
offline import /in/traffic.jsonl >/dev/null
offline workloads | grep support-replies >/dev/null || fail "workloads with no network"
offline audit --offline /in >/dev/null
pass "db upgrade, import, workloads and audit --offline work with --network none and a read-only root"

step "compose.yaml: one container, SQLite"
token=$(openssl rand -hex 24)
cat > "$WORK/env" <<ENV
MODELSURE_ADMIN_TOKEN=$token
MODELSURE_PORT=$PORT_ONE
MODELSURE_INGEST_PORT=$PORT_INGEST
POSTGRES_PASSWORD=$(openssl rand -hex 24)
S3_ACCESS_KEY=smoke
S3_SECRET_KEY=$(openssl rand -hex 24)
MODELSURE_INGEST__BODY_SAMPLE_RATE=1
ENV
compose "$ONE" compose.yaml up -d
wait_healthy "$ONE" compose.yaml modelsure
pass "healthy"
send_and_check "$ONE" compose.yaml modelsure "http://127.0.0.1:$PORT_ONE"
check_app "http://127.0.0.1:$PORT_ONE" "$token"
compose "$ONE" compose.yaml restart modelsure >/dev/null
wait_healthy "$ONE" compose.yaml modelsure
compose "$ONE" compose.yaml exec -T modelsure modelsure workloads | grep support-replies >/dev/null \
  || fail "data did not survive a restart"
pass "data survives a restart"
compose "$ONE" compose.yaml down -v >/dev/null

step "compose.postgres.yaml: api, ingest, worker, Postgres, S3"
sed -i.bak "s/^MODELSURE_PORT=.*/MODELSURE_PORT=$PORT_API/" "$WORK/env"
compose "$SPLIT" compose.postgres.yaml up -d
wait_healthy "$SPLIT" compose.postgres.yaml api ingest worker
pass "healthy"
send_and_check "$SPLIT" compose.postgres.yaml api "http://127.0.0.1:$PORT_INGEST"
check_app "http://127.0.0.1:$PORT_API" "$token"
objects=$(compose "$SPLIT" compose.postgres.yaml exec -T worker python -c \
  "import boto3; print(boto3.client('s3').list_objects_v2(Bucket='modelsure').get('KeyCount', 0))")
[[ $objects -ge 1 ]] || fail "no request text reached the object store"
pass "request text is in the S3 bucket ($objects objects)"
compose "$SPLIT" compose.postgres.yaml stop api ingest worker >/dev/null
for service in api ingest worker; do
  code=$(docker inspect --format '{{.State.ExitCode}}' "$(compose "$SPLIT" compose.postgres.yaml ps -aq "$service")")
  [[ $code == 0 ]] || fail "$service exited with $code on SIGTERM"
done
pass "api, ingest and worker stop cleanly on SIGTERM"

step "All checks passed"
