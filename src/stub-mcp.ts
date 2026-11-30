// Minimal MCP stdio server that only *declares* the agent's tools so `claude -p` can offer
// them to the model as native tools. It never really runs them: claude-cli-model.ts limits
// `claude -p` to one turn (--max-turns 1), reads the tool_use blocks, and the agent loop runs
// the tools.
//
// Tool definitions arrive base64-encoded in TOOLS_JSON_B64: [{ name, description, inputSchema }].

import { createInterface } from 'node:readline';

const tools: unknown = JSON.parse(Buffer.from(process.env.TOOLS_JSON_B64 ?? 'W10=', 'base64').toString('utf8'));

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  let message: { id?: number | string; method?: string; params?: { protocolVersion?: string } };
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method } = message;
  if (id === undefined) return; // notifications need no reply

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'harness', version: '0.1.0' },
      },
    });
  } else if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools } });
  } else if (method === 'tools/call') {
    // Sent on every tool step: claude runs each tool call before --max-turns stops it, so this
    // must reply or claude waits for it. The placeholder never reaches the model (claude stops
    // before the next API call) and the agent loop runs the tool for real.
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'deferred to the agent loop' }] } });
  } else {
    send({ jsonrpc: '2.0', id, result: {} });
  }
});
