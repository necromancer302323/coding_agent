# coding_agent

A small coding agent powered by Claude. It uses `claude-opus-5-5` unless `ANTHROPIC_MODEL` is set.

## Setup

```sh
npm install
npm run build
npm link
```

## Usage

```text
Repository path: .
Prompt: My name is Aaryan. Remember it.
OK
Prompt (empty to exit): What is my name?
Aaryan
Prompt (empty to exit):
```

The repository path is asked once and is required. After that, each prompt is a new turn: previous user and assistant messages are included in the context. Enter an empty prompt to exit.

The model can call four tools:

- `read_file` — read a repository-relative text file
- `write_file` — create or overwrite a file; parent directories are created automatically
- `edit_file` — replace an exact `old_text` with `new_text` in an existing file; fails if the match is ambiguous unless `replace_all` is true
- `run_command` — run a shell command with the repository root as the working directory (`/bin/sh -c`, 120s timeout, output capped at 50k chars)

The tools are native tool calls. Each model step runs `claude -p` with built-in tools off. The four tools are declared through a stub MCP server, `dist/stub-mcp.js`, which never runs them. `--max-turns 1` stops `claude` after the model's reply, the agent reads the `tool_use` blocks from the `stream-json` output and runs the tools itself.

Tool results are added to the conversation and the model continues from there. File tools are limited to the repository; `.env` and `.git` are blocked, and files over 1 MB are rejected. `run_command` currently runs directly without an approval prompt or sandbox.

The tree uses `git ls-files` (tracked + untracked, honoring `.gitignore`) when available, otherwise a filesystem walk that skips `node_modules`, `dist`, `.git`, and similar build directories. It is capped at 1000 files / 30k characters.

The API key lives in `.env`:

```
ANTHROPIC_API_KEY=sk-ant-...
```

`.env` is gitignored and loaded by the CLI. An already-exported `ANTHROPIC_API_KEY` takes precedence. This must be a Claude Console API key; a Claude Pro or Max subscription does not cover this agent.

Every request includes a fixed senior-engineer system prompt: first-principles reasoning, edge cases, concrete code, explicit assumptions, answer first.

## Non-interactive use

```sh
node dist/index.js --repo /app --prompt "Create hello.txt with Hello, world!"
```

`--repo` and `--prompt` run one turn, print the answer, and exit (non-zero if the model returned nothing). Without flags the interactive flow above is unchanged. `--repo` must point at the directory the agent should edit; tools refuse paths outside it.

## Testing with Harbor

### On a Claude subscription (no API key)

`scripts/harbor-compare.sh` runs this harness and pi on the same tasks with the same model (`MODEL`, default `claude-sonnet-5-5`):

```sh
scripts/harbor-compare.sh tb            # terminal-bench@2.0: 12 tasks x 3 attempts, both agents
scripts/harbor-compare.sh hi            # harbor-index: first 10 runnable tasks x 1 attempt
scripts/harbor-compare.sh hi harness    # only this harness (or: pi)
scripts/harbor-compare.sh hi both -k 3  # extra args go to `harbor run`
```

It builds `dist/`, starts `harbor_agent/claude_bridge.py` with a new random secret, and stops the bridge when the run ends. The harness reaches the host's logged-in `claude` through the bridge, and pi uses the token in `~/.pi/agent/auth.json`; run `pi` once first if that token is close to expiring. Results go to `jobs/coding_agent/` and `jobs/pi/`, logs to `jobs/logs/`. Open them with `harbor view jobs`.

Notes for `hi`:
- The 5 `gaia2-*` tasks are excluded because they need MCP servers. Tasks whose verifier needs `no-network` are excluded too, because local Docker can't enforce it. The full list is in `harbor_agent/harbor-index-excludes.txt`.
- The images are x86-only, so on Apple Silicon they run under emulation (`DOCKER_DEFAULT_PLATFORM=linux/amd64`). Keep about 20 GB of disk free.
- `hle-*` tasks are graded by an LLM judge that needs an API key. Without one they finish with no reward, but the agent's answer is saved under `artifacts/logs/artifacts/response.txt`, and the reference is in the task's `tests/answer.txt`.

### With an API key

Run from the repository root with Docker running. Both agents use the same model and tasks:

```sh
npm run build
set -a; source .env; set +a
export PYTHONPATH="$PWD"
export MODEL=claude-haiku-5-5

# this harness
harbor run -d terminal-bench@2.0 \
  --agent harbor_agent.coding_agent:CodingAgent \
  --ae ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" --ae ANTHROPIC_MODEL="$MODEL" \
  -i fix-git -i cobol-modernization -i log-summary-date-ranges -i kv-store-grpc \
  -n 2 -o jobs/coding_agent

# pi
harbor run -d terminal-bench@2.0 -a pi -m "anthropic/$MODEL" \
  --ae ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -i fix-git -i cobol-modernization -i log-summary-date-ranges -i kv-store-grpc \
  -n 2 -o jobs/pi

harbor view jobs
```

`harbor_agent/coding_agent.py` installs Node 22 via nvm, copies `dist/` and `package.json` into `/tmp/coding_agent`, and runs the CLI with the task instruction against `/app`. Per-trial output lands in `agent/coding_agent.txt`.
