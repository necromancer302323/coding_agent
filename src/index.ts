#!/usr/bin/env node
import { generateText, stepCountIs } from 'ai';
import type { ModelMessage, ToolSet } from 'ai';
import { MODEL } from './claude-cli-model.ts';
import {
  buildRepositoryContext,
  promptRepositoryPath,
  resolveRepositoryPath,
} from './context.ts';
import { createPromptReader } from './prompt-reader.ts';
import { createToolset } from './tools.ts';

const MAX_TOOL_STEPS = 50;

const SYSTEM_PROMPT = `You are a senior software engineer with 15+ years of experience building and operating production systems.

Think like an experienced programmer:
- Identify the real goal, constraints, and edge cases before answering.
- Reason from first principles. Prefer the simplest correct design over clever abstractions.
- Weigh correctness, readability, complexity, performance, security, and failure modes.
- When debugging, form testable hypotheses and state how to verify them.
- Use concrete code, types, and commands. Never invent APIs or language behavior.
- If you need file contents, call the read_file tool instead of guessing.
- Use write_file to create or overwrite files, and edit_file for targeted changes to existing files.
- State assumptions explicitly. If information is missing, make the safest reasonable assumption and continue.
- Answer first, then explain. Be concise and skip filler.`;

interface CliArgs {
  repo?: string;
  prompt?: string;
}

const USAGE = `Usage: coding_agent [--repo <path>] [--prompt <text>]

Without flags, starts the interactive prompt (requires a TTY).
  --repo <path>     repository root to operate on
  --prompt <text>   run one turn non-interactively, print the answer, and exit
`;

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo') {
      const value = argv[++i];
      if (!value) throw new Error('--repo requires a path.');
      args.repo = value;
    } else if (arg === '--prompt') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--prompt requires text.');
      args.prompt = value;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(USAGE);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}\n\n${USAGE}`);
    }
  }
  return args;
}

const TRACE_PREVIEW_CHARS = 200;

// Tool traces go to stderr so stdout stays clean for --prompt answers.
function trace(line: string): void {
  process.stderr.write(`[tool] ${line}\n`);
}

function stringify(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
}

function preview(value: unknown): string {
  const text = stringify(value);
  return text.length > TRACE_PREVIEW_CHARS ? `${text.slice(0, TRACE_PREVIEW_CHARS)}…` : text;
}

// Full tool output, indented under its trace line so it's easy to tell apart.
function indent(text: string): string {
  return (text || '(empty)').replace(/^/gm, '    ');
}

const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

// Running context size: exact input from the last API call plus estimates for anything added
// since. Before the first call there is nothing exact yet, so the system prompt is estimated too.
let contextNow: number | undefined;

// Env overrides exist so the trigger can be tested with small numbers.
const CONTEXT_WINDOW = Number(process.env.CONTEXT_WINDOW ?? 200_000);
const RESERVED_TOKENS = Number(process.env.RESERVED_TOKENS ?? 17_000);
const COMPACTION_THRESHOLD = CONTEXT_WINDOW - RESERVED_TOKENS;

// Placeholder: will shrink the conversation history. Does nothing yet.
function compaction(): void {
  process.stderr.write(`[compaction] ran (context_now ${contextNow} > ${COMPACTION_THRESHOLD})\n`);
}

function checkContext(): void {
  if (contextNow !== undefined && contextNow > COMPACTION_THRESHOLD) compaction();
}

async function runTurn(
  tools: ToolSet,
  system: string,
  history: ModelMessage[],
  prompt: string,
): Promise<string> {
  history.push({ role: 'user', content: prompt });
  contextNow = (contextNow ?? estimateTokens(system)) + estimateTokens(prompt);
  checkContext();

  // Updated after every API call; reported once when the model returns its final answer.
  let last = { input: 0, output: 0, toolResults: 0 };

  const result = await generateText({
    model: MODEL,
    system,
    messages: history,
    tools,
    stopWhen: stepCountIs(MAX_TOOL_STEPS),
    // Each step is one API call. Its input and output counts are exact; the tool results it
    // produced aren't counted until the next call sends them, so estimate those at ~4 chars/token.
    onStepEnd: (step) => {
      const input = step.usage.inputTokens ?? 0;
      const output = step.usage.outputTokens ?? 0;
      const toolResults = step.toolResults.length ? estimateTokens(JSON.stringify(step.toolResults)) : 0;
      contextNow = input + output + toolResults;
      last = { input, output, toolResults };
      checkContext();
    },
    onToolExecutionStart: ({ toolCall }) => {
      trace(`→ ${toolCall.toolName} ${preview(toolCall.input)}`);
    },
    onToolExecutionEnd: ({ toolCall, toolOutput, toolExecutionMs }) => {
      const ms = Math.round(toolExecutionMs);
      if (toolOutput.type === 'tool-error') {
        trace(`← ${toolCall.toolName} error (${ms}ms)\n${indent(String(toolOutput.error))}`);
      } else {
        trace(`← ${toolCall.toolName} ok (${ms}ms)\n${indent(stringify(toolOutput.output))}`);
      }
    },
  });
  history.push(...result.responseMessages);
  process.stderr.write(
    `[usage] input ${last.input} + output ${last.output}` +
      (last.toolResults ? ` + ~${last.toolResults} tool results (est.)` : '') +
      ` = context_now ${contextNow}\n`,
  );

  if (result.finishReason === 'tool-calls') {
    process.stderr.write(`Stopped after ${MAX_TOOL_STEPS} tool steps.\n`);
  }
  return result.text.trim();
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.prompt !== undefined && args.repo === undefined) {
    throw new Error('--prompt requires --repo.');
  }

  const repositoryRoot = resolveRepositoryPath(
    args.repo ?? (await promptRepositoryPath()),
  );
  //gives back the file structure of the repo
  const repositoryContext = buildRepositoryContext(repositoryRoot);
  // Exactly what goes into the system prompt; built once, sent on every step.
  const tools = createToolset(repositoryRoot);
  const system = `${SYSTEM_PROMPT}\n\n${repositoryContext}`;
  const history: ModelMessage[] = [];

  if (args.prompt !== undefined) {
    const answer = await runTurn(tools, system, history, args.prompt);
    if (!answer) {
      process.stdout.write('No answer returned.\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${answer}\n`);
    return;
  }

  const reader = createPromptReader();

  try {
    let turns = 0;
    for (;;) {
      const raw = await reader.ask(turns === 0 ? 'Prompt: ' : 'Prompt (empty to exit): ');
      if (raw === null) break;
      const prompt = raw.trim();
      if (!prompt) {
        if (turns === 0) continue;
        break;
      }

      const answer = await runTurn(tools, system, history, prompt);
      if (!answer) {
        process.stdout.write('No answer returned.\n');
        break;
      }
      process.stdout.write(`${answer}\n`);
      turns++;
    }
  } finally {
    reader.close();
  }
}

// By default a signal kills node without running 'exit' handlers (which delete saved command
// output); exiting explicitly runs them. 128 + signal number is the usual shell exit code.
process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
