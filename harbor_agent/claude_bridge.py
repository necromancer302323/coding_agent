"""Host-side bridge: lets a Harbor container use this machine's Claude Code login.

The coding agent calls `claude -p ...` for every model step. Inside the container,
`claude` is a small shim (claude_shim.js) that POSTs its argv and stdin here; this
server runs the real `claude` on the host, which is already logged in, and returns
stdout/stderr/exit code. No token ever enters the container.

Only the exact flags the agent uses are accepted, and built-in tools and settings stay
disabled. The one MCP server allowed is the agent's declare-only stub (dist/stub-mcp.js
from this repo); the bridge rebuilds --mcp-config itself and keeps only the tool schemas,
and --max-turns is pinned to 1, so a container cannot use the bridge to run anything
else on the host. Build the repo (npm run build) before starting the bridge.

Usage:
    python3 harbor_agent/claude_bridge.py            # listens on 127.0.0.1:8392
Then pass the printed CLAUDE_BRIDGE_URL / CLAUDE_BRIDGE_SECRET as agent env.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Flags the agent passes (src/claude-cli-model.ts FLAGS, --system-prompt/--json-schema, and
# toolArgs(): --mcp-config/--allowedTools/--max-turns/--output-format stream-json/--verbose).
BOOL_FLAGS = {"-p", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
              "--verbose"}
VALUE_FLAGS = {"--model", "--effort", "--output-format", "--tools", "--setting-sources",
               "--system-prompt", "--json-schema", "--mcp-config", "--allowedTools", "--max-turns"}
# Values that must stay fixed so the host-side claude has no built-in tools or settings.
PINNED = {"--tools": "", "--setting-sources": ""}
OUTPUT_FORMATS = {"json", "stream-json"}
MODEL_RE = re.compile(r"^claude-[a-z0-9.-]+$")
EFFORTS = {"low", "medium", "high", "xhigh", "max"}
TIMEOUT_SEC = 600

# The only MCP server the bridge will start: the agent's declare-only stub, from this repo.
# The container sends just the tool definitions; the command and path are always ours.
MCP_SERVER = "harness"
STUB_MCP_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                             "dist", "stub-mcp.js")
TOOL_NAME_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


def host_mcp_config(value: str) -> tuple[str, set[str]]:
    """Rebuild the agent's --mcp-config so only the host stub runs, keeping its tool schemas."""
    config = json.loads(value)
    servers = config.get("mcpServers", {})
    if set(servers) != {MCP_SERVER}:
        raise ValueError(f"--mcp-config may only define the {MCP_SERVER!r} server")
    encoded = servers[MCP_SERVER].get("env", {}).get("TOOLS_JSON_B64", "")
    tools = json.loads(base64.b64decode(encoded, validate=True))
    if not isinstance(tools, list) or not tools:
        raise ValueError("TOOLS_JSON_B64 must be a non-empty list")
    names = set()
    for tool in tools:
        if not isinstance(tool, dict) or not TOOL_NAME_RE.match(str(tool.get("name", ""))):
            raise ValueError("invalid tool definition")
        if not isinstance(tool.get("inputSchema"), dict):
            raise ValueError("tool inputSchema must be an object")
        names.add(tool["name"])
    clean = base64.b64encode(json.dumps(tools).encode()).decode()
    rebuilt = {"mcpServers": {MCP_SERVER: {"command": "node", "args": [STUB_MCP_PATH],
                                           "env": {"TOOLS_JSON_B64": clean}}}}
    return json.dumps(rebuilt), names


def validate(args: list[str]) -> list[str]:
    seen: dict[str, str] = {}
    i = 0
    while i < len(args):
        flag = args[i]
        if flag in BOOL_FLAGS:
            i += 1
            continue
        if flag not in VALUE_FLAGS or i + 1 >= len(args):
            raise ValueError(f"flag not allowed: {flag}")
        seen[flag] = args[i + 1]
        i += 2
    for flag, value in PINNED.items():
        if seen.get(flag) != value:
            raise ValueError(f"{flag} must be {value!r}")
    if not MODEL_RE.match(seen.get("--model", "")):
        raise ValueError("invalid --model")
    if "--effort" in seen and seen["--effort"] not in EFFORTS:
        raise ValueError("invalid --effort")
    if seen.get("--output-format") not in OUTPUT_FORMATS:
        raise ValueError("invalid --output-format")
    if "--json-schema" in seen:
        json.loads(seen["--json-schema"])
    tool_mode = "--mcp-config" in seen
    if tool_mode:
        seen["--mcp-config"], names = host_mcp_config(seen["--mcp-config"])
        allowed = seen.get("--allowedTools", "").split(",")
        if not allowed or any(a.removeprefix(f"mcp__{MCP_SERVER}__") not in names for a in allowed):
            raise ValueError("--allowedTools may only list the declared harness tools")
        # One model reply per call: the agent, not the host, runs the tools.
        if seen.get("--max-turns") != "1":
            raise ValueError("--max-turns must be '1'")
        if seen["--output-format"] != "stream-json":
            raise ValueError("tool calls need --output-format stream-json")
    elif {"--allowedTools", "--max-turns"} & seen.keys():
        raise ValueError("--allowedTools/--max-turns need --mcp-config")
    # Rebuild from the allowlist so nothing else can slip through.
    out = ["-p", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]
    if seen["--output-format"] == "stream-json":
        out.append("--verbose")
    for flag, value in seen.items():
        out += [flag, value]
    return out


def make_handler(secret: str):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            if self.path != "/claude" or self.headers.get("authorization") != f"Bearer {secret}":
                self.send_error(403)
                return
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
                args = validate([str(a) for a in body["args"]])
                stdin = str(body.get("stdin", ""))
            except Exception as error:  # noqa: BLE001 - report any bad request to the shim
                self._reply({"code": 2, "stdout": "", "stderr": f"claude-bridge: {error}\n"})
                return
            try:
                proc = subprocess.run(
                    ["claude", *args],
                    input=stdin,
                    capture_output=True,
                    text=True,
                    timeout=TIMEOUT_SEC,
                    cwd=tempfile.gettempdir(),
                    env={**os.environ, "CLAUDE_CODE_ATTRIBUTION_HEADER": "0"},
                )
                result = {"code": proc.returncode, "stdout": proc.stdout, "stderr": proc.stderr}
            except subprocess.TimeoutExpired:
                result = {"code": 124, "stdout": "", "stderr": "claude-bridge: timed out\n"}
            self.log_message("claude %s -> exit %s", _model(args), result["code"])
            self._reply(result)

        def _reply(self, payload: dict) -> None:
            data = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return Handler


def _model(args: list[str]) -> str:
    return args[args.index("--model") + 1] if "--model" in args else "?"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8392)
    parser.add_argument("--secret", help="shared secret (default: random)")
    opts = parser.parse_args()
    secret = opts.secret or secrets.token_urlsafe(24)
    server = ThreadingHTTPServer((opts.host, opts.port), make_handler(secret))
    print(f"CLAUDE_BRIDGE_URL=http://host.docker.internal:{opts.port}", flush=True)
    print(f"CLAUDE_BRIDGE_SECRET={secret}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
