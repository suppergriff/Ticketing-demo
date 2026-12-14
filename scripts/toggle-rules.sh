#!/usr/bin/env bash
set -euo pipefail

# Optional rule toggle helper via Cloudflare REST API.
# Preserves all other rules in the Zone; only toggles enabled on our demo rules.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env.cloudflare}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Error: $ENV_FILE not found. Copy .env.cloudflare.example to .env.cloudflare or toggle rules directly in Cloudflare Dashboard Web UI." >&2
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
  CLOUDFLARE_ZONE_ID="$(cf_api GET "/zones?name=${ROOT_ZONE}" | python3 -c '
import sys, json
res = (json.load(sys.stdin).get("result") or [])
print(res[0]["id"] if res else "")
')"
fi
: "${CLOUDFLARE_ZONE_ID:?Could not resolve CLOUDFLARE_ZONE_ID}"

toggle_phase_rule() {
  local phase="$1"
  local rule_desc="$2"
  local state_bool="$3"

  local existing updated res
  existing="$(cf_api GET "/zones/${CLOUDFLARE_ZONE_ID}/rulesets/phases/${phase}/entrypoint")"
  updated="$(python3 - "$existing" "$rule_desc" "$state_bool" <<'PYEOF'
import sys, json
d = json.loads(sys.argv[1])
desc = sys.argv[2]
enabled = sys.argv[3] == "true"
rules = ((d.get("result") or {}).get("rules") or [])
found = False
out = []
for r in rules:
    clean = {k: v for k, v in r.items() if k not in ("version", "last_updated", "ref")}
    if clean.get("description") == desc:
        clean["enabled"] = enabled
        found = True
    out.append(clean)
if not found:
    sys.stderr.write(f"Rule not found in {desc}\n")
    sys.exit(2)
print(json.dumps({"rules": out}))
PYEOF
)"
  res="$(cf_api PUT "/zones/${CLOUDFLARE_ZONE_ID}/rulesets/phases/${phase}/entrypoint" "$updated")"
  python3 - "$res" "$rule_desc" "$state_bool" <<'PYEOF'
import sys, json
d = json.loads(sys.argv[1])
if d.get("success"):
    print(f"OK: {sys.argv[2]} -> enabled={sys.argv[3]}")
else:
    print(f"ERROR toggling {sys.argv[2]}:", d.get("errors"))
    sys.exit(1)
PYEOF
}

show_status() {
  local custom rl
  custom="$(cf_api GET "/zones/${CLOUDFLARE_ZONE_ID}/rulesets/phases/http_request_firewall_custom/entrypoint")"
  rl="$(cf_api GET "/zones/${CLOUDFLARE_ZONE_ID}/rulesets/phases/http_ratelimit/entrypoint")"
  python3 - "$custom" "$rl" <<'PYEOF'
import sys, json
targets = {
    "Act1-MultiSignal-Ticket-Shield",
    "Act3-AI-Security-For-Apps-Support-Guard",
    "Act1-Ticket-Events-L7-Burst-Limit",
}
found = {}
for raw in (sys.argv[1], sys.argv[2]):
    d = json.loads(raw)
    for r in ((d.get("result") or {}).get("rules") or []):
        if r.get("description") in targets:
            found[r["description"]] = r.get("enabled", False)
for name in sorted(targets):
    state = found.get(name, "NOT_FOUND")
    print(f"  {name:42s} : {state}")
PYEOF
}

case "${1:-}" in
  status)
    show_status
    ;;
  act1)
    [[ "${2:-}" == "on" || "${2:-}" == "off" ]] || { echo "Usage: $0 act1 on|off"; exit 1; }
    val="false"; [[ "$2" == "on" ]] && val="true"
    toggle_phase_rule "http_request_firewall_custom" "Act1-MultiSignal-Ticket-Shield" "$val"
    toggle_phase_rule "http_ratelimit" "Act1-Ticket-Events-L7-Burst-Limit" "$val"
    ;;
  act3)
    [[ "${2:-}" == "on" || "${2:-}" == "off" ]] || { echo "Usage: $0 act3 on|off"; exit 1; }
    val="false"; [[ "$2" == "on" ]] && val="true"
    toggle_phase_rule "http_request_firewall_custom" "Act3-AI-Security-For-Apps-Support-Guard" "$val"
    ;;
  *)
    echo "Usage: $0 {status | act1 on|off | act3 on|off}"
    exit 1
    ;;
esac
