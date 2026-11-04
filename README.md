# opencode-llm

Send a prompt to DeepSeek V4.1 Flash via OpenCode Go.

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

The repository path is asked once and is required. After that, each prompt is a new turn: previous user and assistant messages are included in the context, and the same `x-opencode-session` is reused. Enter an empty prompt to exit.

The model can call three tools:

- `read_file` — read a repository-relative text file
- `write_file` — create or overwrite a file; parent directories are created automatically
- `edit_file` — replace an exact `old_text` with `new_text` in an existing file; fails if the match is ambiguous unless `replace_all` is true

Tool results are added to the conversation and the model continues from there. File access is limited to the repository; `.env` and `.git` are blocked, and files over 1 MB are rejected.

The tree uses `git ls-files` (tracked + untracked, honoring `.gitignore`) when available, otherwise a filesystem walk that skips `node_modules`, `dist`, `.git`, and similar build directories. It is capped at 1000 files / 30k characters.

The API key lives in `.env`:

```
OPENCODE_API_KEY=st_...
```

`.env` is gitignored and loaded by the CLI. An already-exported `OPENCODE_API_KEY` takes precedence.

Every request includes a fixed senior-engineer system prompt: first-principles reasoning, edge cases, concrete code, explicit assumptions, answer first.
