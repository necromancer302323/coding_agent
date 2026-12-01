#!/usr/bin/env bash
# Run a Harbor benchmark on this harness, on pi, on Claude Code, or on harness + pi, with the same model.
#
#   scripts/harbor-compare.sh <tb|hi> [harness|pi|claude|both] [extra harbor run args...]
#
#   tb   terminal-bench@2.0: 12 tasks x 3 attempts, 2 trials at a time per agent
#   hi   harbor-index: first 10 runnable tasks x 1 attempt, 1 trial at a time per agent
#        (x86 images, run under emulation on Apple Silicon)
#
# All agents bill to the Claude subscription, no API key:
#   - this harness talks to the host's logged-in `claude` through harbor_agent/claude_bridge.py,
#     which this script starts with a fresh random secret and stops on exit;
#   - pi uses the OAuth token from ~/.pi/agent/auth.json (run `pi` once to log in/refresh);
#   - claude runs Harbor's built-in claude-code agent with pi's subscription OAuth token
#     (refreshed via `pi auth` when it expires within 6h), or CLAUDE_CODE_OAUTH_TOKEN if set.
#     With HOSTED=1 it runs on Harbor Hub instead of local Docker (needs `harbor auth login`);
#     the token is then uploaded to Harbor Hub as a job-only secret.
#
# Env: MODEL (default claude-sonnet-5-5). Results land in jobs/coding_agent/, jobs/pi/ and jobs/claude-code/.
# Extra args go to `harbor run`, e.g. `-k 3` for more attempts or `-l 5` for fewer tasks.
set -euo pipefail

preset=${1:?usage: scripts/harbor-compare.sh <tb|hi> [harness|pi|claude|both] [harbor run args...]}
which=${2:-both}
shift $(( $# >= 2 ? 2 : 1 ))

cd "$(dirname "$0")/.."
REPO=$PWD
MODEL=${MODEL:-claude-sonnet-5-5}
STAMP=$(date +%Y%m%d-%H%M)
LOGS=$REPO/jobs/logs
mkdir -p "$LOGS"
export PYTHONPATH=$REPO

case $preset in
  tb)
    ARGS=(-d terminal-bench@2.0
      -i fix-git -i cobol-modernization -i prove-plus-comm -i log-summary-date-ranges
      -i kv-store-grpc -i regex-log -i sqlite-db-truncate -i openssl-selfsigned-cert
      -i git-multibranch -i nginx-request-logging -i fix-code-vulnerability -i cancel-async-tasks
      -k 3 -n 2) ;;
  hi)
    ARGS=(-d harbor-index/harbor-index -l 10 -k 1 -n 1)
    while read -r pattern; do
      [[ -z $pattern || $pattern == \#* ]] || ARGS+=(-x "$pattern")
    done < harbor_agent/harbor-index-excludes.txt
    export DOCKER_DEFAULT_PLATFORM=${DOCKER_DEFAULT_PLATFORM:-linux/amd64} ;;
  *) echo "unknown preset: $preset (use tb or hi)" >&2; exit 2 ;;
esac
# pi's nvm + npm install can exceed Harbor's default setup timeout when several containers run.
ARGS+=(-q --agent-setup-timeout-multiplier 3 "$@")

case $which in harness|pi|claude|both) ;; *) echo "unknown agent: $which (use harness, pi, claude or both)" >&2; exit 2 ;; esac

free_gb=$(df -g / | awk 'NR==2{print $4}')
(( free_gb >= 20 )) || echo "warning: only ${free_gb} GB free; Harbor Index images are large" >&2

bridge_pid=
cleanup() {
  [[ -z $bridge_pid ]] || kill "$bridge_pid" 2>/dev/null || true
}
trap cleanup EXIT

# The harness reaches the host's `claude` through the bridge. Start it here, in the main shell,
# so the EXIT trap can stop it; it gets a new random secret every run.
start_bridge() {
  npm run build >/dev/null
  SECRET=$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')
  python3 harbor_agent/claude_bridge.py --secret "$SECRET" >"$LOGS/bridge-$STAMP.log" 2>&1 &
  bridge_pid=$!
  for _ in $(seq 1 20); do
    curl -s -o /dev/null -X POST http://127.0.0.1:8392/claude && return
    sleep 0.5
  done
  echo "bridge did not start; see jobs/logs/bridge-$STAMP.log" >&2
  exit 1
}

run_harness() {
  echo "harness: jobs/coding_agent/$preset-harness-$STAMP (log: jobs/logs/$preset-harness-$STAMP.log)"
  harbor run "${ARGS[@]}" \
    --agent harbor_agent.bridged_agent:BridgedCodingAgent \
    --ae ANTHROPIC_MODEL="$MODEL" \
    --ae CLAUDE_BRIDGE_URL=http://host.docker.internal:8392 \
    --ae CLAUDE_BRIDGE_SECRET="$SECRET" \
    --job-name "$preset-harness-$STAMP" -o jobs/coding_agent -y >"$LOGS/$preset-harness-$STAMP.log" 2>&1
}

run_pi() {
  local token
  token=$(python3 -I - <<'EOF'
import json, os, sys, time
a = json.load(open(os.path.expanduser("~/.pi/agent/auth.json")))["anthropic"]
hours = (a["expires"] / 1000 - time.time()) / 3600
if hours < 1:
    sys.exit(f"pi token expires in {hours:.1f}h; run `pi` once to refresh it")
print(f"pi token valid for {hours:.1f}h", file=sys.stderr)
print(a["access"])
EOF
)
  echo "pi: jobs/pi/$preset-pi-$STAMP (log: jobs/logs/$preset-pi-$STAMP.log)"
  harbor run "${ARGS[@]}" \
    -a pi -m "anthropic/$MODEL" --effort medium \
    --ae ANTHROPIC_OAUTH_TOKEN="$token" \
    --job-name "$preset-pi-$STAMP" -o jobs/pi -y >"$LOGS/$preset-pi-$STAMP.log" 2>&1
}

run_claude() {
  if [[ -z ${CLAUDE_CODE_OAUTH_TOKEN:-} ]]; then
    # Same subscription login pi uses; --min-expiry refreshes it if it would expire mid-run.
    CLAUDE_CODE_OAUTH_TOKEN=$(pi auth print-bearer-token --provider anthropic --min-expiry 6h) || {
      echo "couldn't get pi's Anthropic token; run \`pi\` once to log in" >&2
      exit 1
    }
    export CLAUDE_CODE_OAUTH_TOKEN  # hosted runs read it from the environment by name
  fi
  # CLAUDE_FORCE_OAUTH makes Claude Code use the subscription token instead of looking for an API key.
  local where auth
  if [[ ${HOSTED:-0} == 1 ]]; then
    # Hosted runs only receive named secrets; a bare name reads the value from this environment,
    # so the token stays off the command line. direct = Claude Code calls Anthropic itself
    # (the default Hub gateway proxy is meant for API keys, not subscription tokens).
    where="Harbor Hub"
    auth=(--launch --credential-mode direct
      --one-off-secret CLAUDE_CODE_OAUTH_TOKEN --one-off-secret CLAUDE_FORCE_OAUTH=1)
  else
    where="local Docker"
    auth=(--ae CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN" --ae CLAUDE_FORCE_OAUTH=1)
  fi
  echo "claude-code on $where: jobs/claude-code/$preset-claude-$STAMP (log: jobs/logs/$preset-claude-$STAMP.log)"
  harbor run "${ARGS[@]}" \
    -a claude-code -m "anthropic/$MODEL" --effort medium \
    "${auth[@]}" \
    --job-name "$preset-claude-$STAMP" -o jobs/claude-code -y >"$LOGS/$preset-claude-$STAMP.log" 2>&1
}

case $which in
  harness) start_bridge; run_harness ;;
  pi) run_pi ;;
  claude) run_claude ;;
  both)
    start_bridge
    # Start pi first and let it download the tasks; two jobs filling Harbor's task cache
    # at once can corrupt it.
    run_pi & pi_pid=$!
    until compgen -G "jobs/pi/$preset-pi-$STAMP/*__*" >/dev/null || ! kill -0 "$pi_pid" 2>/dev/null; do
      sleep 5
    done
    run_harness & h_pid=$!
    status=0
    wait "$pi_pid" || status=$?
    wait "$h_pid" || status=$?
    exit $status ;;
esac
