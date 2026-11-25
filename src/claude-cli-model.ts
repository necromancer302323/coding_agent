import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';

// Runs each model step through `claude -p`, so calls bill to the Claude subscription
// the CLI is logged into instead of an API key. Tool calls are emulated via --json-schema.

const MODEL_ID = process.env.ANTHROPIC_MODEL || 'claude-opus-5-5';
//gives me the barebone model
const FLAGS = [
  '-p',
  '--model', MODEL_ID,
  '--effort', 'medium',
  '--output-format', 'json',
  '--tools', '',
  '--strict-mcp-config',
  '--setting-sources', '',
  '--disable-slash-commands',
  '--no-session-persistence',
];

const CLI_NOTE =
  'The CLI that runs you adds an account email and environment details to this conversation. They belong to the machine running this program, not to the person you are talking to, so never use or repeat them.';

const TOOL_NOTE =
  'Answer through StructuredOutput. Put your message to the user in text. To run tools, list them in tool_calls; each result comes back as a "tool" entry and you get another turn. Leave tool_calls empty once you are done.';

type Reply = { text?: string; tool_calls?: Array<{ name: string; input: unknown }> };

type CliResult = {
  is_error: boolean;
  subtype: string;
  result?: string;
  structured_output?: unknown;
  stop_reason?: string;
  usage?: CliUsage & { iterations?: CliUsage[] };
};

type CliUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

const withoutDialect = ({ $schema, ...schema }: { $schema?: string }) => schema;

const textOf = (parts: Array<{ type: string; text?: string }>) =>
  parts.map((part) => (part.type === 'text' ? part.text : '')).join('');

function transcript(prompt: LanguageModelV4Prompt) {
  return prompt.flatMap((message): Array<Record<string, unknown>> => {
    if (message.role === 'system') return [];
    if (message.role === 'user') return [{ role: 'user', content: textOf(message.content) }];
    if (message.role === 'tool') {
      return message.content.flatMap((part) =>
        part.type === 'tool-result'
          ? [{ role: 'tool', id: part.toolCallId, name: part.toolName, result: 'value' in part.output ? part.output.value : part.output }]
          : [],
      );
    }
    const calls = message.content.flatMap((part) =>
      part.type === 'tool-call' ? [{ id: part.toolCallId, name: part.toolName, input: part.input }] : [],
    );
    return [{ role: 'assistant', content: textOf(message.content), ...(calls.length > 0 && { tool_calls: calls }) }];
  });
}

function replySchema(tools: LanguageModelV4FunctionTool[]) {
  return {
    type: 'object',
    properties: {
      text: { type: 'string' },
      tool_calls: {
        type: 'array',
        items: {
          anyOf: tools.map(({ name, description, inputSchema }) => ({
            type: 'object',
            description,
            properties: { name: { const: name }, input: withoutDialect(inputSchema) },
            required: ['name', 'input'],
            additionalProperties: false,
          })),
        },
      },
    },
    required: ['text', 'tool_calls'],
    additionalProperties: false,
  };
}

async function runClaude(system: string, input: string, schema: object | undefined, signal?: AbortSignal) {
  const args = [...FLAGS, '--system-prompt', system, ...(schema ? ['--json-schema', JSON.stringify(schema)] : [])];
  const proc = spawn('claude', args, {
    cwd: tmpdir(),
    env: { ...process.env, CLAUDE_CODE_ATTRIBUTION_HEADER: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(signal && { signal }),
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
  proc.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', resolve);
    proc.stdin.end(input);
  });
  signal?.throwIfAborted();

  let result: CliResult;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error(`claude -p exited ${exitCode}: ${(stderr || stdout).trim()}`);
  }
  if (result.is_error) throw new Error(`claude -p ${result.subtype}: ${result.result ?? ''}`);
  if (schema && result.structured_output === undefined) throw new Error('claude -p returned no structured output');
  return result;
}

export const MODEL: LanguageModelV4 = {
  specificationVersion: 'v4',
  provider: 'claude-cli',
  modelId: MODEL_ID,
  supportedUrls: {},

  async doGenerate({ prompt, tools, responseFormat, abortSignal }: LanguageModelV4CallOptions) {
    const functionTools = (tools ?? []).filter((tool): tool is LanguageModelV4FunctionTool => tool.type === 'function');
    const schema =
      functionTools.length > 0
        ? replySchema(functionTools)
        : responseFormat?.type === 'json' && responseFormat.schema
          ? withoutDialect(responseFormat.schema)
          : undefined;
    const system = [
      ...prompt.flatMap((message) => (message.role === 'system' ? [message.content] : [])),
      ...(functionTools.length > 0 ? [TOOL_NOTE] : []),
      CLI_NOTE,
    ].join('\n');
    const turns = transcript(prompt);
    const input =
      turns.length === 1 && turns[0]?.role === 'user'
        ? String(turns[0].content)
        : `Conversation so far as JSON, oldest first. Write the assistant's next turn.\n${JSON.stringify(turns)}`;

    const { result, structured_output, stop_reason, usage: cliUsage = {} } = await runClaude(system, input, schema, abortSignal);
    // One `claude -p` run can make several API calls (e.g. structured-output retries), and its
    // top-level usage sums them. The last iteration is the final API call in this run, whose
    // output we return as this step's content.
    const usage = cliUsage.iterations?.at(-1) ?? cliUsage;
    const reply = functionTools.length > 0 ? (structured_output as Reply) : undefined;
    const text = reply ? reply.text : schema ? JSON.stringify(structured_output) : result;
    const calls = reply?.tool_calls ?? [];
    const content: LanguageModelV4Content[] = [
      ...(text ? [{ type: 'text' as const, text }] : []),
      ...calls.map(({ name, input }) => ({
        type: 'tool-call' as const,
        toolCallId: crypto.randomUUID(),
        toolName: name,
        input: JSON.stringify(input),
      })),
    ];
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheWrite = usage.cache_creation_input_tokens ?? 0;
    const noCache = usage.input_tokens ?? 0;

    return {
      content,
      finishReason: { unified: calls.length > 0 ? 'tool-calls' : 'stop', raw: stop_reason },
      usage: {
        //total tokens=inputTokens
        inputTokens: { total: noCache + cacheRead + cacheWrite, noCache, cacheRead, cacheWrite },
        outputTokens: { total: usage.output_tokens, text: undefined, reasoning: undefined },
      },
      warnings: [],
    };
  },

  async doStream() {
    throw new Error('the claude -p model only supports generateText');
  },
};
