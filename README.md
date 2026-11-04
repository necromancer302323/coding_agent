# opencode-llm

Send a prompt to DeepSeek V4.1 Flash via OpenCode Go.

```sh
npm install
npm run build
npm link

opencode-llm "Explain what a race condition is"
echo "Summarize README.md" | opencode-llm
```

The API key lives in `.env`:

```
OPENCODE_API_KEY=st_...
```

`.env` is gitignored and loaded by the CLI. An already-exported `OPENCODE_API_KEY` takes precedence.

Every request includes a fixed senior-engineer system prompt: first-principles reasoning, edge cases, concrete code, explicit assumptions, answer first.
