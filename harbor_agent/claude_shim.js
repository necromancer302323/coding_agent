#!/usr/bin/env node
// Stand-in for `claude` inside a Harbor container: forwards argv + stdin to the host
// bridge (claude_bridge.py), which runs the real, logged-in `claude`, and replays its
// stdout/stderr/exit code. Configured by CLAUDE_BRIDGE_URL and CLAUDE_BRIDGE_SECRET.

const url = process.env.CLAUDE_BRIDGE_URL;
const secret = process.env.CLAUDE_BRIDGE_SECRET;
const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("claude-bridge-shim\n");
  process.exit(0);
}
if (!url || !secret) {
  process.stderr.write(
    "claude shim: CLAUDE_BRIDGE_URL and CLAUDE_BRIDGE_SECRET must be set\n",
  );
  process.exit(2);
}

// Async IIFE instead of top-level await: the installed file has no .mjs extension.
(async () => {
  let stdin = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) stdin += chunk;

  try {
    const response = await fetch(`${url}/claude`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ args, stdin }),
      signal: AbortSignal.timeout(660_000),
    });
    if (!response.ok)
      throw new Error(`bridge returned HTTP ${response.status}`);
    const { code, stdout, stderr } = await response.json();
    process.stdout.write(stdout ?? "");
    process.stderr.write(stderr ?? "");
    process.exitCode = code ?? 1;
  } catch (error) {
    process.stderr.write(
      `claude shim: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
})();
