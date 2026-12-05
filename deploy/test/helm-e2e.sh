#!/usr/bin/env bash
# Installs the Helm chart on a throwaway kind cluster and checks it works, twice:
#
#   1. values-minimal.yaml: one pod, SQLite on a volume, image loaded straight into the node.
#   2. values-onprem.yaml, air-gapped style: the image comes from a private registry, the chart
#      from a packaged .tgz, Postgres and the object store from deploy/helm/examples, and the
#      model feed is off.
#
# For each: wait for readiness, /healthz through a port-forward, create an ingest key, send a
# batch, list workloads, `helm test`, `helm upgrade` (the token must survive; in split mode the
# migration job must run), `helm uninstall`. The cluster and registry are deleted at the end
# unless KEEP=1. Safe to run again.
#
#   deploy/test/helm-e2e.sh            (or: make helm-e2e)
#
# Needs Docker, kind, kubectl, helm and curl on PATH (or KIND, KUBECTL, HELM set to their paths),
# the image modelsure:dev (make image), and about 4 GB free.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CHART="$ROOT/deploy/helm/modelsure"
EXAMPLES="$ROOT/deploy/helm/examples"
KIND=${KIND:-kind}
KUBECTL=${KUBECTL:-kubectl}
HELM=${HELM:-helm}
IMAGE=${IMAGE:-modelsure:dev}
CLUSTER=modelsure-e2e
REGISTRY=modelsure-e2e-registry
REGISTRY_PORT=5001
LOCAL_PORT=14400
WORK=$(mktemp -d "${TMPDIR:-/tmp}/modelsure-helm-e2e.XXXXXX")
export KUBECONFIG="$WORK/kubeconfig"
PF_PID=""

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
pass() { printf '    ok   %s\n' "$*"; }
fail() { printf '    FAIL %s\n' "$*" >&2; exit 1; }
k() { "$KUBECTL" "$@"; }

cleanup() {
  # Stop the previous forward and wait until it has let go of the port, or the next request
  # could still reach the service it pointed at.
  if [[ -n $PF_PID ]]; then
    kill "$PF_PID" 2>/dev/null || true
    wait "$PF_PID" 2>/dev/null || true
    PF_PID=""
  fi
  if [[ ${KEEP:-0} == 1 ]]; then
    echo "KEEP=1: cluster $CLUSTER and registry $REGISTRY left running (KUBECONFIG=$KUBECONFIG)."
    return
  fi
  step "Cleaning up"
  "$KIND" delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true
  docker rm -f "$REGISTRY" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  echo "    deleted the cluster and the registry; kept $IMAGE"
}
trap cleanup EXIT

batch() {
  local now
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf '{"requests":[{"ts":"%s","workload":"support-replies","model":"gpt-4.1-mini","messages":[{"role":"user","content":"Where is my order?"}],"response":{"content":"It ships tomorrow."},"usage":{"input_tokens":12,"output_tokens":5},"latency":{"total_ms":640}}]}' "$now"
}

port_forward() { # port_forward <namespace> <service> <port>
  # Stop the previous forward and wait until it has let go of the port, or the next request
  # could still reach the service it pointed at.
  if [[ -n $PF_PID ]]; then
    kill "$PF_PID" 2>/dev/null || true
    wait "$PF_PID" 2>/dev/null || true
    PF_PID=""
  fi
  # Call kubectl itself, not the k function: a function in the background runs in a subshell,
  # and killing that would leave kubectl holding the port.
  "$KUBECTL" -n "$1" port-forward "service/$2" "$LOCAL_PORT:$3" >"$WORK/pf.log" 2>&1 &
  PF_PID=$!
  for _ in $(seq 30); do
    curl -fsS "http://127.0.0.1:$LOCAL_PORT/healthz" >/dev/null 2>&1 && return
    sleep 1
  done
  cat "$WORK/pf.log" >&2
  fail "port-forward to $2 did not answer"
}

admin_token() { # admin_token <namespace> <release>
  k -n "$1" get secret "$2" -o jsonpath='{.data.admin-token}' | base64 -d
}

# exercise <namespace> <release> <app service> <ingest service> <ingest port>
exercise() {
  local ns=$1 release=$2 app=$3 ingest=$4 ingest_port=$5 key reply
  k -n "$ns" rollout status "deployment/$app" --timeout=180s >/dev/null
  pass "deployment/$app is ready"
  port_forward "$ns" "$app" 4000
  pass "GET /healthz: $(curl -fsS "http://127.0.0.1:$LOCAL_PORT/healthz")"
  key=$(k -n "$ns" exec "deployment/$app" -- modelsure keys create --name e2e 2>/dev/null)
  [[ $key == msk_* ]] || fail "could not create an ingest key"
  pass "created an ingest key with kubectl exec"
  port_forward "$ns" "$ingest" "$ingest_port"
  reply=$(curl -fsS -X POST "http://127.0.0.1:$LOCAL_PORT/ingest/v1/requests" \
    -H "Authorization: Bearer $key" -H 'Content-Type: application/json' --data-binary "$(batch)")
  grep -q '"accepted":1' <<<"$reply" || fail "ingest answered: $reply"
  pass "POST /ingest/v1/requests accepted the batch"
  k -n "$ns" exec "deployment/$app" -- modelsure workloads | grep support-replies >/dev/null \
    || fail "the workload is not listed"
  pass "the workload is listed"
  "$HELM" test "$release" -n "$ns" --logs >/dev/null || fail "helm test"
  pass "helm test"
}

step "Checking tools"
for tool in docker "$KIND" "$KUBECTL" "$HELM" curl; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done
docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "$IMAGE not found; build it with: make image"
pass "docker, kind, kubectl, helm, curl and $IMAGE are here"

step "Starting a private registry and a kind cluster that pulls from it"
docker inspect "$REGISTRY" >/dev/null 2>&1 \
  || docker run -d --restart=no --name "$REGISTRY" -p "127.0.0.1:$REGISTRY_PORT:5000" registry:3 >/dev/null
if ! grep -qx "$CLUSTER" <<<"$("$KIND" get clusters 2>/dev/null)"; then
  cat > "$WORK/kind.yaml" <<YAML
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
containerdConfigPatches:
  - |-
    [plugins."io.containerd.grpc.v1.cri".registry]
      config_path = "/etc/containerd/certs.d"
YAML
  "$KIND" create cluster --name "$CLUSTER" --config "$WORK/kind.yaml" --wait 120s
fi
"$KIND" get kubeconfig --name "$CLUSTER" > "$KUBECONFIG"
docker network connect kind "$REGISTRY" 2>/dev/null || true
# Inside the cluster the registry is reached as $REGISTRY:5000, over plain HTTP.
for node in $("$KIND" get nodes --name "$CLUSTER"); do
  docker exec "$node" mkdir -p "/etc/containerd/certs.d/$REGISTRY:5000"
  printf '[host."http://%s:5000"]\n' "$REGISTRY" | docker exec -i "$node" cp /dev/stdin "/etc/containerd/certs.d/$REGISTRY:5000/hosts.toml"
done
pass "cluster $CLUSTER and registry $REGISTRY are up"

step "Minimal install: one pod, SQLite, image loaded into the node"
"$KIND" load docker-image "$IMAGE" --name "$CLUSTER" >/dev/null
k create namespace ms-minimal --dry-run=client -o yaml | k apply -f - >/dev/null
"$HELM" upgrade --install modelsure "$CHART" -n ms-minimal -f "$CHART/values-minimal.yaml" \
  --set image.registry= --set image.repository="${IMAGE%%:*}" --set image.tag="${IMAGE##*:}" \
  --set image.pullPolicy=Never --wait --timeout 5m >/dev/null
pass "helm install"
exercise ms-minimal modelsure modelsure-all modelsure-all 4000
token=$(admin_token ms-minimal modelsure)
"$HELM" upgrade modelsure "$CHART" -n ms-minimal --reuse-values \
  --set settings.INGEST__RETENTION_DAYS=7 --wait --timeout 5m >/dev/null
[[ $(admin_token ms-minimal modelsure) == "$token" ]] || fail "the admin token changed on upgrade"
k -n ms-minimal rollout status deployment/modelsure-all --timeout=180s >/dev/null
k -n ms-minimal exec deployment/modelsure-all -- modelsure workloads | grep support-replies >/dev/null \
  || fail "data lost on upgrade"
pass "helm upgrade keeps the admin token and the data"
"$HELM" uninstall modelsure -n ms-minimal --wait >/dev/null
k -n ms-minimal get pvc modelsure-data >/dev/null || fail "the data volume was deleted on uninstall"
pass "helm uninstall keeps the data volume"
k delete namespace ms-minimal --wait >/dev/null

step "Air-gapped style install: private registry, packaged chart, Postgres, object store, feed off"
docker tag "$IMAGE" "127.0.0.1:$REGISTRY_PORT/modelsure/modelsure:e2e"
docker push -q "127.0.0.1:$REGISTRY_PORT/modelsure/modelsure:e2e" >/dev/null
pass "pushed the image to the private registry"
# Postgres and the object store stand in for services the site already runs, so the node pulls
# their images itself. (`kind load` cannot import multi-platform images from Docker's containerd
# image store.) Only ModelSure comes from the private registry, which is what is under test.
"$HELM" package "$CHART" -d "$WORK" >/dev/null
package=$(ls "$WORK"/modelsure-*.tgz)
pass "packaged $(basename "$package")"
ns=ms-onprem
k create namespace "$ns" --dry-run=client -o yaml | k apply -f - >/dev/null
pg_password=$(openssl rand -hex 24)
k -n "$ns" create secret generic modelsure-postgres --from-literal=password="$pg_password" \
  --dry-run=client -o yaml | k apply -f - >/dev/null
k -n "$ns" create secret generic modelsure-db \
  --from-literal=database-url="postgresql://modelsure:$pg_password@modelsure-postgres:5432/modelsure" \
  --dry-run=client -o yaml | k apply -f - >/dev/null
k -n "$ns" create secret generic modelsure-s3 --from-literal=aws-access-key-id=modelsure \
  --from-literal=aws-secret-access-key="$(openssl rand -hex 24)" --dry-run=client -o yaml | k apply -f - >/dev/null
k -n "$ns" apply -f "$EXAMPLES/postgres.yaml" -f "$EXAMPLES/objectstore.yaml" >/dev/null
k -n "$ns" rollout status statefulset/modelsure-postgres --timeout=180s >/dev/null
k -n "$ns" rollout status statefulset/modelsure-objectstore --timeout=180s >/dev/null
pass "Postgres and the object store are ready"
"$HELM" upgrade --install modelsure "$package" -n "$ns" -f "$CHART/values-onprem.yaml" \
  --set image.registry="$REGISTRY:5000" --set image.tag=e2e \
  --set api.replicas=1 --set ingest.replicas=1 --wait --timeout 5m >/dev/null
pass "helm install from the packaged chart"
exercise "$ns" modelsure modelsure-api modelsure-ingest 4318
[[ $(k -n "$ns" get configmap modelsure -o jsonpath='{.data.MODELSURE_FEED}') == off ]] || fail "feed is not off"
pass "the model feed is off"
"$HELM" upgrade modelsure "$package" -n "$ns" --reuse-values --set worker.replicas=2 --wait --timeout 5m >/dev/null
k -n "$ns" get events --field-selector involvedObject.name=modelsure-migrate -o name | grep . >/dev/null \
  || fail "the migration job did not run on upgrade"
pass "helm upgrade ran the migration job"
"$HELM" uninstall modelsure -n "$ns" --wait >/dev/null
pass "helm uninstall"

step "All checks passed"
