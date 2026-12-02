import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FunctionTool,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';

// Runs each model step through `claude -p`, so calls bill to the Claude subscription
// the CLI is logged into instead of an API key.
//
// Tools are native: the agent's tools are declared to `claude -p` through a stub MCP server
// (stub-mcp.ts) that never really runs them. claude does send each call to the stub, which
// answers with a placeholder, but `--max-turns 1` stops claude before the API call that would
// show that placeholder to the model. The tool_use blocks are read from the stream-json output,
// and the AI SDK loop runs the real tools and sends their results back on the next step.

const MODEL_ID = process.env.ANTHROPIC_MODEL || 'claude-opus-5-5';
//gives me the barebone model
const FLAGS = [
  '-p',
  '--model', MODEL_ID,
  '--effort', 'medium',
  '--tools', '',
  '--strict-mcp-config',
  '--setting-sources', '',
  '--disable-slash-commands',
  '--no-session-persistence',
];

const MCP_SERVER = 'harness';
const MCP_PREFIX = `mcp__${MCP_SERVER}__`;
// Same extension as this module: stub-mcp.ts under `npm run dev`, stub-mcp.js from dist/.
const STUB_MCP_PATH = fileURLToPath(new URL(`./stub-mcp${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url));

const CLI_NOTE =
  'The CLI that runs you adds an account email and environment details to this conversation. They belong to the machine running this program, not to the person you are talking to, so never use or repeat them.';

const TOOL_NOTE =
  `Your tools are named ${MCP_PREFIX}<name>. Call them directly when you need them. Each call is run by the agent and its result comes back in the next turn, where the conversation JSON lists earlier calls and their results as "tool_calls" and "tool" entries under the short tool names. Keep working with tools until the task is done, then reply without calling a tool.`;

type ToolCall = { name: string; input: unknown };
type Reply = { text?: string; tool_calls?: ToolCall[] };
type ContentBlock = { type: string; text?: string; name?: string; input?: unknown };
type StreamEvent = {
  type: string;
  subtype?: string;
  message?: { content?: ContentBlock[] };
  mcp_servers?: Array<{ name: string; status: string }>;
} & Partial<CliResult>;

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

type Image = { mediaType: string; data: string };
type ToolOutput = Extract<LanguageModelV4Prompt[number], { role: 'tool' }>['content'][number] & { type: 'tool-result' };

/**
 * The conversation as JSON-ready turns. Images in tool results can't go inside the JSON text,
 * so each one is replaced by a placeholder ("[image 1 ...]") and collected in `images`, to be
 * sent as real image blocks after the JSON.
 */
function transcript(prompt: LanguageModelV4Prompt) {
  const images: Image[] = [];
  const resultOf = (output: ToolOutput['output']): unknown => {
    if (output.type !== 'content') return 'value' in output ? output.value : output;
    return output.value
      .map((part) => {
        if (part.type === 'text') return part.text;
        if (part.type === 'file' && part.mediaType.startsWith('image/') && part.data.type === 'data') {
          const { data } = part.data;
          images.push({ mediaType: part.mediaType, data: typeof data === 'string' ? data : Buffer.from(data).toString('base64') });
          return `[image ${images.length}, attached after the conversation JSON]`;
        }
        return `[${part.type} not shown]`;
      })
      .join('\n');
  };
  const turns = prompt.flatMap((message): Array<Record<string, unknown>> => {
    if (message.role === 'system') return [];
    if (message.role === 'user') return [{ role: 'user', content: textOf(message.content) }];
    if (message.role === 'tool') {
      return message.content.flatMap((part) =>
        part.type === 'tool-result'
          ? [{ role: 'tool', id: part.toolCallId, name: part.toolName, result: resultOf(part.output) }]
          : [],
      );
    }
    const calls = message.content.flatMap((part) =>
      part.type === 'tool-call' ? [{ id: part.toolCallId, name: part.toolName, input: part.input }] : [],
    );
    return [{ role: 'assistant', content: textOf(message.content), ...(calls.length > 0 && { tool_calls: calls }) }];
  });
  return { turns, images };
}

// One stream-json user message: the text, then each image labelled with its number.
function streamJsonInput(text: string, images: Image[]): string {
  const content = [
    { type: 'text', text },
    ...images.flatMap((image, i) => [
      { type: 'text', text: `Image ${i + 1}:` },
      { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
    ]),
  ];
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

// Flags that hand the tools to claude as native MCP tools and stop it after the first reply.
function toolArgs(tools: LanguageModelV4FunctionTool[]): string[] {
  const definitions = tools.map(({ name, description, inputSchema }) => ({
    name,
    description: description ?? '',
    inputSchema: withoutDialect(inputSchema),
  }));
  const config = {
    mcpServers: {
      [MCP_SERVER]: {
        command: 'node',
        args: [STUB_MCP_PATH],
        env: { TOOLS_JSON_B64: Buffer.from(JSON.stringify(definitions)).toString('base64') },
      },
    },
  };
  return [
    '--mcp-config', JSON.stringify(config),
    '--allowedTools', tools.map(({ name }) => MCP_PREFIX + name).join(','),
    '--max-turns', '1',
    '--output-format', 'stream-json',
    '--verbose',
  ];
}

// The model's reply from a stream-json run: its text and the native tool_use blocks.
function parseStream(stdout: string, exitCode: number | null, stderr: string): CliResult & Reply {
  const events = stdout.split('\n').flatMap((line): StreamEvent[] => {
    try {
      return line.trim() ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
  // Without the stub server the model has no tools and tends to write fake calls as text.
  const init = events.find((event) => event.type === 'system' && event.subtype === 'init');
  const server = init?.mcp_servers?.find(({ name }) => name === MCP_SERVER);
  if (server && server.status !== 'connected') {
    throw new Error(`stub MCP server ${STUB_MCP_PATH} is ${server.status}; the model would have no tools`);
  }
  const result = events.findLast((event) => event.type === 'result');
  if (!result) throw new Error(`claude -p exited ${exitCode}: ${(stderr || stdout).trim().slice(-2000)}`);
  // error_max_turns is expected: after a tool call (answered by the stub), --max-turns 1 stops
  // claude before its second API call.
  if (result.is_error && result.subtype !== 'error_max_turns') {
    throw new Error(`claude -p ${result.subtype}: ${result.result ?? ''}`);
  }
  const blocks = events.flatMap((event) => (event.type === 'assistant' ? (event.message?.content ?? []) : []));
  const text = blocks.flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n');
  const tool_calls = blocks.flatMap((block): ToolCall[] =>
    block.type === 'tool_use' && block.name?.startsWith(MCP_PREFIX)
      ? [{ name: block.name.slice(MCP_PREFIX.length), input: block.input ?? {} }]
      : [],
  );
  return { ...(result as CliResult), text, tool_calls };
}

async function runClaude(args: string[], input: string, signal?: AbortSignal) {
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
  return { stdout, stderr, exitCode };
}

function parseJson(stdout: string, exitCode: number | null, stderr: string, schema: object | undefined): CliResult {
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
      functionTools.length === 0 && responseFormat?.type === 'json' && responseFormat.schema
        ? withoutDialect(responseFormat.schema)
        : undefined;
    const system = [
      ...prompt.flatMap((message) => (message.role === 'system' ? [message.content] : [])),
      ...(functionTools.length > 0 ? [TOOL_NOTE] : []),
      CLI_NOTE,
    ].join('\n');
    const { turns, images } = transcript(prompt);
    const text =
      turns.length === 1 && turns[0]?.role === 'user'
        ? String(turns[0].content)
        : `Conversation so far as JSON, oldest first. Write the assistant's next turn.\n${JSON.stringify(turns)}`;

    const withTools = functionTools.length > 0;
    // Images need stream-json input, which claude only accepts together with stream-json
    // output, as the tool path uses. Calls without tools (the summarizer) keep the placeholders.
    const sendImages = withTools && images.length > 0;
    const input = sendImages ? streamJsonInput(text, images) : text;
    const args = [
      ...FLAGS,
      '--system-prompt', system,
      ...(withTools ? toolArgs(functionTools) : ['--output-format', 'json']),
      ...(sendImages ? ['--input-format', 'stream-json'] : []),
      ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
    ];
    const { stdout, stderr, exitCode } = await runClaude(args, input, abortSignal);
    const parsed = withTools ? parseStream(stdout, exitCode, stderr) : parseJson(stdout, exitCode, stderr, schema);
    const { result, structured_output, stop_reason, usage: cliUsage = {} } = parsed;
    // One `claude -p` run can make several API calls, and its top-level usage sums them. The
    // last iteration is the final API call in this run, whose output we return as this step's content.
    const usage = cliUsage.iterations?.at(-1) ?? cliUsage;
    const reply = withTools ? (parsed as Reply) : undefined;
    const answer = reply ? reply.text : schema ? JSON.stringify(structured_output) : result;
    const calls = reply?.tool_calls ?? [];
    const content: LanguageModelV4Content[] = [
      ...(answer ? [{ type: 'text' as const, text: answer }] : []),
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
