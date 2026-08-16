#!/usr/bin/env bash
#
# One-shot Vercel deploy.
#
#   npx vercel login          # do this first, needs a browser
#   ./scripts/deploy-vercel.sh
#
# Reads credentials from .env.local, pushes them to the Vercel project as production
# environment variables, then deploys. Safe to re-run: existing vars are replaced.

set -euo pipefail
cd "$(dirname "$0")/.."

BOLD=$'\033[1m'; GREEN=$'\033[32m'; RED=$'\033[31m'; DIM=$'\033[2m'; RESET=$'\033[0m'

# ---------------------------------------------------------------- preflight

if ! npx vercel whoami >/dev/null 2>&1; then
  echo "${RED}Not logged in to Vercel.${RESET}"
  echo "Run:  npx vercel login"
  exit 1
fi
echo "${GREEN}Logged in as$(npx vercel whoami 2>/dev/null | tail -1)${RESET}"

if [ ! -f .env.local ]; then
  echo "${RED}.env.local not found.${RESET}"; exit 1
fi

# Read a key out of .env.local without sourcing the file (values may contain spaces/quotes).
read_env() {
  python3 - "$1" <<'PY'
import sys
key = sys.argv[1]
for line in open('.env.local'):
    line = line.strip()
    if not line or line.startswith('#') or '=' not in line:
        continue
    k, v = line.split('=', 1)
    if k.strip() == key:
        v = v.strip()
        if len(v) > 1 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        print(v)
        break
PY
}

# ---------------------------------------------------------------- access code

ACCESS_CODE_VALUE="${ACCESS_CODE:-$(read_env ACCESS_CODE)}"
if [ -z "$ACCESS_CODE_VALUE" ]; then
  echo ""
  echo "${BOLD}No ACCESS_CODE set.${RESET} This gates the public deployment so only people"
  echo "with the code can read your Gmail and Drive."
  read -rp "Access code to use: " ACCESS_CODE_VALUE
  [ -z "$ACCESS_CODE_VALUE" ] && { echo "${RED}An access code is required.${RESET}"; exit 1; }
fi

# ---------------------------------------------------------------- link project

echo ""
echo "${BOLD}Linking project…${RESET}"
npx vercel link --yes >/dev/null
echo "${GREEN}linked${RESET}"

# ---------------------------------------------------------------- env vars

push_env() {
  local key="$1" value="$2"
  if [ -z "$value" ]; then
    echo "  ${RED}skip${RESET} $key ${DIM}(empty in .env.local)${RESET}"
    return
  fi
  npx vercel env rm "$key" production --yes >/dev/null 2>&1 || true
  printf '%s' "$value" | npx vercel env add "$key" production >/dev/null 2>&1
  echo "  ${GREEN}set${RESET}  $key ${DIM}(${#value} chars)${RESET}"
}

echo ""
echo "${BOLD}Pushing environment variables…${RESET}"
push_env GOOGLE_CLIENT_ID     "$(read_env GOOGLE_CLIENT_ID)"
push_env GOOGLE_CLIENT_SECRET "$(read_env GOOGLE_CLIENT_SECRET)"
push_env GOOGLE_REFRESH_TOKEN "$(read_env GOOGLE_REFRESH_TOKEN)"
push_env OPENAI_API_KEY       "$(read_env OPENAI_API_KEY)"
push_env ACCESS_CODE          "$ACCESS_CODE_VALUE"

# Vercel's filesystem is read-only outside /tmp and has no Bun, so the real gbrain CLI cannot run
# there. Setting this explicitly avoids a 5s exec-probe for the gbrain binary on every cold start.
push_env BRAIN_STORE          "memory"

# ---------------------------------------------------------------- deploy

echo ""
echo "${BOLD}Deploying to production…${RESET}"
npx vercel deploy --prod --yes

echo ""
echo "${GREEN}${BOLD}Done.${RESET}"
echo "Access code: ${BOLD}${ACCESS_CODE_VALUE}${RESET}  ${DIM}— include this in the submission email${RESET}"
echo ""
echo "${DIM}Verify:${RESET}"
echo "  curl -s <your-url>/api/health | python3 -m json.tool | head -20"
echo "  ${DIM}# expect  \"ready\": true  and  \"gated\": true${RESET}"
