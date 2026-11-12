# opencode-llm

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

Run from the repository root with Docker running. Both agents use the same model and tasks:

```sh
npm run build
set -a; source .env; set +a
export PYTHONPATH="$PWD"
export MODEL=claude-haiku-5-5

# this harness
harbor run -d terminal-bench@2.0 \
  --agent harbor_agent.opencode_llm:OpenCodeLlmAgent \
  --ae ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" --ae ANTHROPIC_MODEL="$MODEL" \
  -i fix-git -i cobol-modernization -i log-summary-date-ranges -i kv-store-grpc \
  -n 2 -o jobs/opencode-llm

# pi
harbor run -d terminal-bench@2.0 -a pi -m "anthropic/$MODEL" \
  --ae ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -i fix-git -i cobol-modernization -i log-summary-date-ranges -i kv-store-grpc \
  -n 2 -o jobs/pi

harbor view jobs
```

`harbor_agent/opencode_llm.py` installs Node 22 via nvm, copies `dist/` and `package.json` into `/tmp/opencode-llm`, and runs the CLI with the task instruction against `/app`. Per-trial output lands in `agent/opencode-llm.txt`.
