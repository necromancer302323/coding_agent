"""Harbor agent adapter for the coding_agent CLI in this repository.

Usage:
    PYTHONPATH=$PWD harbor run ... \
        --agent harbor_agent.coding_agent:CodingAgent \
        --ae CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN"

The CLI calls `claude -p` for every model step, so Claude Code is installed in the
container and authenticates with a subscription token from `claude setup-token`.
"""

from __future__ import annotations

import shlex
from pathlib import Path
from typing import override

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

REPO_ROOT = Path(__file__).resolve().parents[1]
REMOTE_ROOT = "/tmp/coding_agent"


class CodingAgent(BaseInstalledAgent):
    capabilities = AgentCapabilities()

    @staticmethod
    @override
    def name() -> str:
        return "coding_agent"

    @override
    def version(self) -> str | None:
        return "0.1.0"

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
                "node --version && npm --version && "
                "npm install -g --no-fund --no-audit @anthropic-ai/claude-code && claude --version"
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

    @override
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        log_path = f"{self.environment_logs_dir}/coding_agent.txt"
        repo_dir = (
            'REPO=/app; [ -d "$REPO" ] || REPO=/; '
        )
        command = (
            'if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi; '
            f"mkdir -p {self.environment_logs_dir}; "
            f"{repo_dir}"
            f"node {REMOTE_ROOT}/dist/index.js --repo \"$REPO\" "
            f"--prompt {shlex.quote(instruction)} "
            f"2>&1 | tee {log_path}"
        )
        await self.exec_as_agent(environment, command=command)
