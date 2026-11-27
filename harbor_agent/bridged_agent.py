"""Harbor adapter that runs the coding agent without a Claude token in the container.

Same as CodingAgent, but instead of installing Claude Code in the container it
installs claude_shim.js as `claude`, which forwards each `claude -p` call to
claude_bridge.py on the host (where Claude Code is already logged in).

Usage:
    python3 harbor_agent/claude_bridge.py   # prints CLAUDE_BRIDGE_URL / _SECRET
    PYTHONPATH=$PWD harbor serve
    # agent: {"import_path": "harbor_agent.bridged_agent:BridgedCodingAgent",
    #         "env": {"CLAUDE_BRIDGE_URL": ..., "CLAUDE_BRIDGE_SECRET": ...}}
"""

from __future__ import annotations

from typing import override

from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.environments.base import BaseEnvironment

from harbor_agent.coding_agent import REMOTE_ROOT, REPO_ROOT, CodingAgent

SHIM_PATH = REPO_ROOT / "harbor_agent" / "claude_shim.js"


class BridgedCodingAgent(CodingAgent):
    @staticmethod
    @override
    def name() -> str:
        return "coding_agent_bridged"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl", "bash"))
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"mkdir -p {REMOTE_ROOT}; "
                "if ! command -v node >/dev/null 2>&1; then "
                f"{nvm_node_install_snippet()}; "
                "fi; "
                'if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi; '
                "node --version"
            ),
            timeout_sec=420,
        )
        await environment.upload_file(REPO_ROOT / "package.json", f"{REMOTE_ROOT}/package.json")
        await self.exec_as_agent(
            environment,
            command=(
                'if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi; '
                f"npm install --prefix {REMOTE_ROOT} --omit=dev --no-fund --no-audit"
            ),
            timeout_sec=420,
        )
        await environment.upload_dir(REPO_ROOT / "dist", f"{REMOTE_ROOT}/dist")
        await environment.upload_file(SHIM_PATH, f"{REMOTE_ROOT}/claude_shim.js")
        await self.exec_as_root(
            environment,
            command=f"install -m 755 {REMOTE_ROOT}/claude_shim.js /usr/local/bin/claude",
        )
