#!/usr/bin/env bash
set -Eeuo pipefail

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

info() {
  printf '[deploy-linux] %s\n' "$*"
}

if [[ $# -lt 2 ]]; then
  die "Usage: sudo $0 <observability-center-release-root> <expected-run-id>"
fi
if [[ ${EUID} -ne 0 ]]; then
  die "Run with sudo so the script can update systemd and Kubernetes."
fi

CENTER_ROOT="$(cd -- "$1" && pwd -P)"
EXPECTED_RUN_ID="$2"
SERVICE_DIR="$CENTER_ROOT/observability-query-service"
ARTIFACT_DIR="$CENTER_ROOT/complaint-observability-demo/artifacts"
K8S_NAMESPACE="${K8S_NAMESPACE:-monitoring}"
K8S_DEPLOYMENT="${K8S_DEPLOYMENT:-observability-query-service}"
K8S_SERVICE="${K8S_SERVICE:-observability-query-service}"
CONTAINER_NAME="${CONTAINER_NAME:-observability-query-service}"
PUBLIC_PORT="${PUBLIC_PORT:-18787}"
K8S_SERVICE_PORT="${K8S_SERVICE_PORT:-8787}"
PUBLIC_UNIT="${PUBLIC_UNIT:-observability-query-service-public.service}"
UNIT_FILE="/etc/systemd/system/$PUBLIC_UNIT"
ENV_DIR="${ENV_DIR:-/etc/openan}"
ENV_FILE="${ENV_DIR}/observability-query-service-public.env"
SERVICE_USER="${SERVICE_USER:-${SUDO_USER:-}}"
PYTHON_BIN="$(command -v python3 || true)"
CURL_BIN="$(command -v curl || true)"
KUBECTL=(k3s kubectl)
OPENSEARCH_INDEX="${OBS_OPENSEARCH_INDEX:-a2at-logs-v2}"
# Optional workflow store: QUERY_PG_DSN is a PostgreSQL connection string, QUERY_MYSQL_DSN a mysql:// URL.
# Leave both empty to deploy without a store; the deployment is then unchanged.
QUERY_PG_DSN="${QUERY_PG_DSN:-}"
QUERY_MYSQL_DSN="${QUERY_MYSQL_DSN:-}"
QUERY_PG_SECRET="${QUERY_PG_SECRET:-observability-query-service-db}"
[[ -z "$QUERY_PG_DSN" || -z "$QUERY_MYSQL_DSN" ]] || die "Set only one of QUERY_PG_DSN and QUERY_MYSQL_DSN."
QUERY_DSN="${QUERY_MYSQL_DSN:-$QUERY_PG_DSN}"
QUERY_DSN_ENV="OBS_PG_DSN"
QUERY_DRIVER="psycopg2"
QUERY_DRIVER_PACKAGE="psycopg2-binary"
if [[ "$QUERY_DSN" == mysql* ]]; then
  QUERY_DSN_ENV="OBS_MYSQL_DSN"
  QUERY_DRIVER="pymysql"
  QUERY_DRIVER_PACKAGE="PyMySQL"
fi

[[ -n "$SERVICE_USER" ]] || die "Set SERVICE_USER or invoke through sudo from the intended service account."
id "$SERVICE_USER" >/dev/null 2>&1 || die "Service account does not exist: $SERVICE_USER"
[[ -n "$PYTHON_BIN" ]] || die "python3 was not found."
[[ -n "$CURL_BIN" ]] || die "curl was not found."
[[ -f "$SERVICE_DIR/observability_query_service/server.py" ]] || die "Query service source is missing under $SERVICE_DIR"
[[ -f "$SERVICE_DIR/observability_query_service/__main__.py" ]] || die "Python module entry point is missing."
[[ -d "$ARTIFACT_DIR" ]] || die "Demo artifacts directory is missing: $ARTIFACT_DIR"
grep -Fq 'HOST = os.environ.get("HOST"' "$SERVICE_DIR/observability_query_service/server.py" || die "This release does not honor HOST; deploy a release with the bind-address fix."
[[ "$CENTER_ROOT" != *[[:space:]]* ]] || die "Release paths containing whitespace are not supported by this systemd unit."

NODE_COUNT="$("${KUBECTL[@]}" get nodes --no-headers | wc -l | tr -d ' ')"
[[ "$NODE_COUNT" == "1" ]] || die "This deployment script expects a single-node K3s cluster; found $NODE_COUNT nodes."
if [[ -n "${K3S_NODE_IP:-}" ]]; then
  NODE_IP="$K3S_NODE_IP"
else
  NODE_IP="$("${KUBECTL[@]}" get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')"
fi
[[ "$NODE_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Could not determine the K3s node IPv4 address. Set K3S_NODE_IP explicitly."

HOST_PROMETHEUS_URL="${QUERY_HOST_PROMETHEUS_URL:-http://127.0.0.1:19090}"
HOST_JAEGER_URL="${QUERY_HOST_JAEGER_URL:-http://127.0.0.1:16687}"
HOST_OPENSEARCH_URL="${QUERY_HOST_OPENSEARCH_URL:-http://127.0.0.1:19200}"
POD_PROMETHEUS_URL="${QUERY_POD_PROMETHEUS_URL:-http://$NODE_IP:19090}"
POD_JAEGER_URL="${QUERY_POD_JAEGER_URL:-http://$NODE_IP:16687}"
POD_OPENSEARCH_URL="${QUERY_POD_OPENSEARCH_URL:-http://$NODE_IP:19200}"

"${KUBECTL[@]}" -n "$K8S_NAMESPACE" get "deployment/$K8S_DEPLOYMENT" >/dev/null
"${KUBECTL[@]}" -n "$K8S_NAMESPACE" get "service/$K8S_SERVICE" >/dev/null

for url in \
  "$HOST_PROMETHEUS_URL/api/v1/status/buildinfo" \
  "$HOST_JAEGER_URL/api/v3/services" \
  "$HOST_OPENSEARCH_URL/" \
  "$POD_PROMETHEUS_URL/api/v1/status/buildinfo" \
  "$POD_JAEGER_URL/api/v3/services" \
  "$POD_OPENSEARCH_URL/"; do
  "$CURL_BIN" --fail --silent --show-error --max-time 8 "$url" >/dev/null || die "Storage preflight failed: $url"
done

if [[ -n "$QUERY_DSN" ]]; then
  "$PYTHON_BIN" -c "import $QUERY_DRIVER" 2>/dev/null || die "A workflow store DSN is set but $QUERY_DRIVER is not installed for $PYTHON_BIN. Install it with: pip install $QUERY_DRIVER_PACKAGE"
  QUERY_DSN="$QUERY_DSN" "$PYTHON_BIN" - "$SERVICE_DIR" <<'PY' || die "A workflow store DSN is set but the store is not usable. The account of the connection string needs permission to create tables in its database and, when that database does not exist, the right to create it (CREATEDB on PostgreSQL, CREATE on the database on MySQL)."
import os
import sys

sys.path.insert(0, sys.argv[1])
from observability_query_service.storage import DatabaseMissing, StorageUnavailable, WorkflowStorage

storage = WorkflowStorage(os.environ["QUERY_DSN"])
try:
    storage.ensure_database()
    storage.ensure_schema()
except DatabaseMissing as error:
    raise SystemExit(str(error) + ". Create the database yourself or give the account the right to create databases, then restart the service.")
except StorageUnavailable as error:
    raise SystemExit(str(error))
PY
  "${KUBECTL[@]}" -n "$K8S_NAMESPACE" exec "deployment/$K8S_DEPLOYMENT" -- python3 -c "import $QUERY_DRIVER" >/dev/null 2>&1 \
    || die "A workflow store DSN is set but the image of $K8S_DEPLOYMENT has no $QUERY_DRIVER. Rebuild that image with $QUERY_DRIVER_PACKAGE first."
  "${KUBECTL[@]}" -n "$K8S_NAMESPACE" create secret generic "$QUERY_PG_SECRET" --from-literal=dsn="$QUERY_DSN" \
    --dry-run=client -o yaml | "${KUBECTL[@]}" -n "$K8S_NAMESPACE" apply -f - >/dev/null
  info "Workflow store configured: secret $K8S_NAMESPACE/$QUERY_PG_SECRET, synced by the host process only."
fi

DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PATCH_JSON="$("$PYTHON_BIN" - \
  "$CENTER_ROOT" "$POD_PROMETHEUS_URL" "$POD_JAEGER_URL" "$POD_OPENSEARCH_URL" \
  "$OPENSEARCH_INDEX" "$DEPLOYED_AT" "$CONTAINER_NAME" "$K8S_SERVICE_PORT" \
  "$([[ -n "$QUERY_DSN" ]] && echo "$QUERY_PG_SECRET" || echo "")" "$QUERY_DSN_ENV" <<'PY'
import json
import sys

root, prometheus_url, jaeger_url, opensearch_url, opensearch_index, deployed_at, container_name, service_port, db_secret, dsn_env = sys.argv[1:]
service_dir = f"{root}/observability-query-service"
artifact_dir = f"{root}/complaint-observability-demo/artifacts"

env = [
    {"name": "PYTHONDONTWRITEBYTECODE", "value": "1"},
    {"name": "HOST", "value": "0.0.0.0"},
    {"name": "PORT", "value": service_port},
    {"name": "OBS_ARTIFACT_DIR", "value": "/data/artifacts"},
    {"name": "OBS_PROMETHEUS_URL", "value": prometheus_url},
    {"name": "OBS_JAEGER_URL", "value": jaeger_url},
    {"name": "OBS_OPENSEARCH_URL", "value": opensearch_url},
    {"name": "OBS_OPENSEARCH_INDEX", "value": opensearch_index},
]
if db_secret:
    env.append({"name": dsn_env, "valueFrom": {"secretKeyRef": {"name": db_secret, "key": "dsn"}}})
# The host process syncs the store; the pod only reads it, whichever way the store is configured.
env.append({"name": "OBS_SYNC_INTERVAL_SECONDS", "value": "0"})
patch = {
    "spec": {
        "template": {
            "metadata": {
                "annotations": {"observability.openan/deployed-at": deployed_at}
            },
            "spec": {
                "hostNetwork": False,
                "dnsPolicy": "ClusterFirst",
                "containers": [
                    {
                        "name": container_name,
                        "command": ["python3", "-m", "observability_query_service"],
                        "args": [],
                        "workingDir": "/app",
                        "env": env,
                        "readinessProbe": {
                            "httpGet": {"path": "/healthz", "port": int(service_port)},
                            "periodSeconds": 5,
                            "timeoutSeconds": 3,
                            "failureThreshold": 6,
                        },
                        "volumeMounts": [
                            {"name": "query-service-source", "mountPath": "/app", "readOnly": True},
                            {"name": "demo-artifacts", "mountPath": "/data/artifacts", "readOnly": True},
                        ],
                    }
                ],
                "volumes": [
                    {"name": "query-service-source", "hostPath": {"path": service_dir, "type": "Directory"}},
                    {"name": "demo-artifacts", "hostPath": {"path": artifact_dir, "type": "Directory"}},
                ],
            },
        }
    }
}
print(json.dumps(patch, separators=(",", ":")))
PY
)"

info "Updating Kubernetes deployment from $CENTER_ROOT"
"${KUBECTL[@]}" -n "$K8S_NAMESPACE" patch "deployment/$K8S_DEPLOYMENT" --type=strategic --patch "$PATCH_JSON"
"${KUBECTL[@]}" -n "$K8S_NAMESPACE" rollout status "deployment/$K8S_DEPLOYMENT" --timeout=120s

install -d -m 0755 "$ENV_DIR"
ENV_TMP="$(mktemp)"
UNIT_TMP="$(mktemp)"
trap 'rm -f "$ENV_TMP" "$UNIT_TMP"' EXIT
cat > "$ENV_TMP" <<EOF
PYTHONPATH=$SERVICE_DIR
HOST=0.0.0.0
PORT=$PUBLIC_PORT
OBS_ARTIFACT_DIR=$ARTIFACT_DIR
OBS_PROMETHEUS_URL=$HOST_PROMETHEUS_URL
OBS_JAEGER_URL=$HOST_JAEGER_URL
OBS_OPENSEARCH_URL=$HOST_OPENSEARCH_URL
OBS_OPENSEARCH_INDEX=$OPENSEARCH_INDEX
EOF
# The connection string carries a password: only root, which reads the file for systemd, may see it.
if [[ -n "$QUERY_DSN" ]]; then
  printf '%s=%s\n' "$QUERY_DSN_ENV" "$QUERY_DSN" >> "$ENV_TMP"
  ENV_MODE=0600
else
  ENV_MODE=0644
fi
chmod "$ENV_MODE" "$ENV_TMP"
install -m "$ENV_MODE" "$ENV_TMP" "$ENV_FILE"

cat > "$UNIT_TMP" <<EOF
[Unit]
Description=OpenAN observability query service public upstream
After=network-online.target docker.service
Wants=network-online.target docker.service

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$SERVICE_DIR
EnvironmentFile=$ENV_FILE
ExecStartPre=$CURL_BIN --fail --silent --show-error --max-time 10 $HOST_PROMETHEUS_URL/api/v1/status/buildinfo
ExecStartPre=$CURL_BIN --fail --silent --show-error --max-time 10 $HOST_JAEGER_URL/api/v3/services
ExecStartPre=$CURL_BIN --fail --silent --show-error --max-time 10 $HOST_OPENSEARCH_URL/
ExecStart=$PYTHON_BIN -m observability_query_service
Restart=on-failure
RestartSec=5
TimeoutStartSec=90
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 "$UNIT_TMP"
if [[ -f "$UNIT_FILE" ]] && ! cmp -s "$UNIT_TMP" "$UNIT_FILE"; then
  cp -a "$UNIT_FILE" "$UNIT_FILE.backup.$(date -u +%Y%m%d%H%M%S)"
fi
install -m 0644 "$UNIT_TMP" "$UNIT_FILE"
systemctl daemon-reload

if systemctl is-active --quiet "$PUBLIC_UNIT"; then
  systemctl stop "$PUBLIC_UNIT"
fi

SOCKET_INFO="$(ss -ltnpH "sport = :$PUBLIC_PORT" || true)"
if [[ -n "$SOCKET_INFO" ]]; then
  PIDS="$(printf '%s\n' "$SOCKET_INFO" | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u)"
  [[ -n "$PIDS" ]] || die "Port $PUBLIC_PORT is occupied by a process whose PID cannot be identified."
  while IFS= read -r pid; do
    [[ -n "$pid" ]] || continue
    PROCESS_ARGS="$(ps -p "$pid" -o args= 2>/dev/null || true)"
    [[ "$PROCESS_ARGS" == *observability_query_service* ]] || die "Port $PUBLIC_PORT is held by an unexpected process (PID $pid): $PROCESS_ARGS"
    info "Stopping unmanaged query process PID $pid"
    kill -TERM "$pid"
  done <<< "$PIDS"
fi

for _ in {1..30}; do
  if ! ss -ltnH "sport = :$PUBLIC_PORT" | grep -q LISTEN; then
    break
  fi
  sleep 0.5
done
ss -ltnH "sport = :$PUBLIC_PORT" | grep -q LISTEN && die "Port $PUBLIC_PORT is still occupied after stopping the old query process."

systemctl enable "$PUBLIC_UNIT" >/dev/null
systemctl start "$PUBLIC_UNIT"
systemctl is-active --quiet "$PUBLIC_UNIT" || die "$PUBLIC_UNIT did not become active. Check journalctl -u $PUBLIC_UNIT."

SERVICE_CLUSTER_IP="$("${KUBECTL[@]}" -n "$K8S_NAMESPACE" get "service/$K8S_SERVICE" -o jsonpath='{.spec.clusterIP}')"
[[ -n "$SERVICE_CLUSTER_IP" ]] || die "Could not read the ClusterIP for $K8S_SERVICE."
"$PYTHON_BIN" - "$SERVICE_CLUSTER_IP" "$EXPECTED_RUN_ID" "$PUBLIC_PORT" "$K8S_SERVICE_PORT" <<'PY'
import json
import sys
import urllib.request

cluster_ip, expected_run_id, public_port, service_port = sys.argv[1:]
base_urls = {
    "host-upstream": f"http://127.0.0.1:{public_port}",
    "kubernetes-service": f"http://{cluster_ip}:{service_port}",
}

def get_json(url, method="GET", body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"} if data is not None else {},
        method=method,
    )
    with urllib.request.urlopen(request, timeout=15) as response:
        return json.loads(response.read().decode("utf-8"))

seen = {}
for name, base in base_urls.items():
    health = get_json(base + "/healthz")
    if health.get("status") != "ready":
        raise SystemExit(f"{name} health is not ready: {health}")
    page = get_json(base + "/api/v1/observability/workflows", "POST", {})
    run_ids = [item.get("runId") for item in page.get("items", [])]
    if expected_run_id not in run_ids:
        raise SystemExit(f"{name} did not return expected run {expected_run_id}: {run_ids}")
    if not run_ids:
        raise SystemExit(f"{name} returned no workflow runs")
    seen[name] = run_ids

if set(seen["host-upstream"]) != set(seen["kubernetes-service"]):
    raise SystemExit(f"Public host and Kubernetes run lists differ: {seen}")

print(json.dumps({"expectedRunId": expected_run_id, "runIds": seen["host-upstream"], "sources": ["trace", "metric", "log"]}, ensure_ascii=False))
PY

info "Deployment verified. Host upstream :$PUBLIC_PORT and Kubernetes Service $K8S_NAMESPACE/$K8S_SERVICE return the expected run."
systemctl show "$PUBLIC_UNIT" --property=MainPID,WorkingDirectory,ExecStart --no-pager
