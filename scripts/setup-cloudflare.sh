#!/usr/bin/env bash
set -euo pipefail

# Optional API automation script.
# Requires .env.cloudflare with CLOUDFLARE_API_TOKEN (and optionally CLOUDFLARE_ZONE_ID).
# Safely merges rules by description without overwriting existing Zone rules.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env.cloudflare}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Error: $ENV_FILE not found. Copy .env.cloudflare.example to .env.cloudflare or configure via Cloudflare Dashboard Web UI (see DEMO_RUNBOOK.md)." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

: "${CLOUDFLARE_API_TOKEN:?Missing CLOUDFLARE_API_TOKEN in $ENV_FILE}"
DEMO_HOSTNAME="${DEMO_HOSTNAME:-ticket-01.griffhu.top}"
API="https://api.cloudflare.com/client/v4"

cf_api() {
  local method="$1"
  local path="$2"
  local data="${3:-}"
  if [[ -n "$data" ]]; then
    curl -sS -X "$method" "${API}${path}" \
      -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
      -H "Content-Type: application/json" \
      --data-binary "$data"
  else
    curl -sS -X "$method" "${API}${path}" \
      -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
      -H "Content-Type: application/json"
  fi
}

if [[ -z "${CLOUDFLARE_ZONE_ID:-}" ]]; then
  ROOT_ZONE="$(echo "$DEMO_HOSTNAME" | awk -F. '{print $(NF-1)"."$NF}')"
  echo "Resolving Zone ID for ${ROOT_ZONE}..."
  CLOUDFLARE_ZONE_ID="$(cf_api GET "/zones?name=${ROOT_ZONE}" | python3 -c '
import sys, json
d = json.load(sys.stdin)
res = d.get("result") or []
print(res[0]["id"] if res else "")
')"
  if [[ -z "$CLOUDFLARE_ZONE_ID" ]]; then
    echo "Error: Could not resolve CLOUDFLARE_ZONE_ID for ${ROOT_ZONE}. Please set it in $ENV_FILE." >&2
    exit 1
  fi
  echo "Resolved CLOUDFLARE_ZONE_ID=${CLOUDFLARE_ZONE_ID}"
fi

echo ""
echo "=== 1. Enable AI Security for Apps ==="
AI_RES="$(cf_api PUT "/zones/${CLOUDFLARE_ZONE_ID}/ai-security/settings" '{"enabled":true}')"
python3 - "$AI_RES" <<'PYEOF'
import sys, json
d = json.loads(sys.argv[1])
if d.get("success"):
    print("OK: AI Security for Apps enabled.")
else:
    print("WARN: Could not enable AI Security for Apps via API:", d.get("errors"))
    print("Fallback: Cloudflare Dashboard -> Security -> Settings / AI Security for Apps -> Enable.")
PYEOF

echo ""
echo "=== 2. Register POST /api/support in API Shield Endpoint Management & attach cf-llm label ==="
OP_PAYLOAD="$(python3 - "$DEMO_HOSTNAME" <<'PYEOF'
import sys, json
print(json.dumps([{"method": "POST", "host": sys.argv[1], "endpoint": "/api/support"}]))
PYEOF
)"
OP_RES="$(cf_api POST "/zones/${CLOUDFLARE_ZONE_ID}/api_gateway/operations" "$OP_PAYLOAD")"
OP_ID="$(python3 - "$OP_RES" <<'PYEOF'
import sys, json
d = json.loads(sys.argv[1])
res = d.get("result") or []
if isinstance(res, list) and res:
    print(res[0].get("operation_id", ""))
elif isinstance(res, dict):
    print(res.get("operation_id", ""))
PYEOF
)"

if [[ -z "$OP_ID" ]]; then
  LIST_RES="$(cf_api GET "/zones/${CLOUDFLARE_ZONE_ID}/api_gateway/operations?host=${DEMO_HOSTNAME}&method=POST&endpoint=%2Fapi%2Fsupport")"
  OP_ID="$(python3 - "$LIST_RES" <<'PYEOF'
import sys, json
d = json.loads(sys.argv[1])
for item in (d.get("result") or []):
    if item.get("endpoint") == "/api/support" and item.get("method") == "POST":
        print(item.get("operation_id", ""))
        break
PYEOF
)"
fi

if [[ -n "$OP_ID" ]]; then
  echo "Found operation_id=${OP_ID}; attaching managed label cf-llm..."
  LBL_RES="$(cf_api PUT "/zones/${CLOUDFLARE_ZONE_ID}/api_gateway/operations/${OP_ID}/labels" '{"managed":["cf-llm"]}')"
  python3 - "$LBL_RES" <<'PYEOF'
import sys, json
d = json.loads(sys.argv[1])
if d.get("success"):
    print("OK: Attached cf-llm label to POST /api/support.")
else:
    print("WARN: Label attach failed:", d.get("errors"))
    print("Fallback: Dashboard -> Security -> API Shield -> Endpoint Management -> Add POST /api/support -> attach managed label cf-llm.")
PYEOF
else
  echo "WARN: Could not auto-register POST /api/support (check API Shield permissions)."
  echo "Fallback: Dashboard -> Security -> API Shield -> Endpoint Management -> Add POST https://${DEMO_HOSTNAME}/api/support -> attach managed label cf-llm."
fi

echo ""
echo "=== 3. Upsert Act 1 & Act 3 Custom WAF Rules (preserving existing rules) ==="
EXISTING_CUSTOM="$(cf_api GET "/zones/${CLOUDFLARE_ZONE_ID}/rulesets/phases/http_request_firewall_custom/entrypoint")"
MERGED_CUSTOM="$(python3 - "$EXISTING_CUSTOM" "$DEMO_HOSTNAME" <<'PYEOF'
import sys, json

existing = json.loads(sys.argv[1])
host = sys.argv[2]

rules = []
if existing.get("success") and isinstance(existing.get("result"), dict):
    rules = existing["result"].get("rules") or []

act1_rule = {
    "description": "Act1-MultiSignal-Ticket-Shield",
    "enabled": True,
    "expression": (
        f'(http.host eq "{host}" and http.request.uri.path eq "/api/events" and cf.waf.score lt 40) or '
        f'(http.host eq "{host}" and http.request.uri.path eq "/api/events" and http.request.uri.query contains "UNION SELECT")'
    ),
    "action": "block",
    "action_parameters": {
        "response": {
            "status_code": 403,
            "content_type": "application/json",
            "content": json.dumps({
                "blocked": True,
                "layer": "cloudflare_waf_custom",
                "rule": "Act1-MultiSignal-Ticket-Shield",
                "message": "Request blocked at Cloudflare Edge (Attack Score / SQLi multi-signal match).",
            }),
        }
    },
}

act3_rule = {
    "description": "Act3-AI-Security-For-Apps-Support-Guard",
    "enabled": True,
    "expression": (
        f'(http.host eq "{host}" and http.request.uri.path eq "/api/support") and ('
        '(cf.llm.prompt.injection_score lt 20) or '
        '(cf.llm.prompt.pii_detected) or '
        '(cf.llm.prompt.token_count gt 1500))'
    ),
    "action": "block",
    "action_parameters": {
        "response": {
            "status_code": 403,
            "content_type": "application/json",
            "content": json.dumps({
                "blocked": True,
                "layer": "cloudflare_ai_security_for_apps",
                "rule": "Act3-AI-Security-For-Apps-Support-Guard",
                "message": "Malicious AI prompt blocked inline at Cloudflare WAF (0 Worker executions, 0 Tokens consumed).",
            }),
        }
    },
}

managed_names = {act1_rule["description"], act3_rule["description"]}
preserved = []
for r in rules:
    if r.get("description") in managed_names:
        continue
    clean = {k: v for k, v in r.items() if k not in ("version", "last_updated", "ref")}
    preserved.append(clean)

preserved.extend([act1_rule, act3_rule])
print(json.dumps({"rules": preserved}))
PYEOF
)"

CUSTOM_RES="$(cf_api PUT "/zones/${CLOUDFLARE_ZONE_ID}/rulesets/phases/http_request_firewall_custom/entrypoint" "$MERGED_CUSTOM")"
python3 - "$CUSTOM_RES" <<'PYEOF'
import sys, json
d = json.loads(sys.argv[1])
if d.get("success"):
    print("OK: Upserted Act1-MultiSignal-Ticket-Shield and Act3-AI-Security-For-Apps-Support-Guard.")
else:
    print("ERROR updating custom WAF rules:", d.get("errors"))
    sys.exit(1)
PYEOF

echo ""
echo "=== 4. Upsert Act 1 L7 Rate Limiting Rule (preserving existing rules) ==="
EXISTING_RL="$(cf_api GET "/zones/${CLOUDFLARE_ZONE_ID}/rulesets/phases/http_ratelimit/entrypoint")"
MERGED_RL="$(python3 - "$EXISTING_RL" "$DEMO_HOSTNAME" <<'PYEOF'
import sys, json

existing = json.loads(sys.argv[1])
host = sys.argv[2]

rules = []
if existing.get("success") and isinstance(existing.get("result"), dict):
    rules = existing["result"].get("rules") or []

rl_rule = {
    "description": "Act1-Ticket-Events-L7-Burst-Limit",
    "enabled": True,
    "expression": f'http.host eq "{host}" and http.request.uri.path eq "/api/events"',
    "action": "block",
    "action_parameters": {
        "response": {
            "status_code": 429,
            "content_type": "application/json",
            "content": json.dumps({
                "blocked": True,
                "layer": "cloudflare_rate_limiting",
                "rule": "Act1-Ticket-Events-L7-Burst-Limit",
                "message": "Rate limit exceeded on /api/events (>15 req / 10s per IP).",
            }),
        }
    },
    "ratelimit": {
        "characteristics": ["cf.colo.id", "ip.src"],
        "period": 10,
        "requests_per_period": 15,
        "mitigation_timeout": 30,
    },
}

preserved = []
for r in rules:
    if r.get("description") == rl_rule["description"]:
        continue
    clean = {k: v for k, v in r.items() if k not in ("version", "last_updated", "ref")}
    preserved.append(clean)

preserved.append(rl_rule)
print(json.dumps({"rules": preserved}))
PYEOF
)"

RL_RES="$(cf_api PUT "/zones/${CLOUDFLARE_ZONE_ID}/rulesets/phases/http_ratelimit/entrypoint" "$MERGED_RL")"
python3 - "$RL_RES" <<'PYEOF'
import sys, json
d = json.loads(sys.argv[1])
if d.get("success"):
    print("OK: Upserted Act1-Ticket-Events-L7-Burst-Limit.")
else:
    print("ERROR updating rate limit rules:", d.get("errors"))
    sys.exit(1)
PYEOF

echo ""
echo "Setup complete. Run ./scripts/demo-cli.sh all to verify."
