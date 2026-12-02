#!/usr/bin/env node
import { generateText, stepCountIs } from 'ai';
import type { ModelMessage, ToolSet } from 'ai';
import { MODEL } from './claude-cli-model.ts';
import { compact, estimateTokens, jsonTokens } from './compaction.ts';
import {
  buildRepositoryContext,
  promptRepositoryPath,
  resolveRepositoryPath,
} from './context.ts';
import { createPromptReader } from './prompt-reader.ts';
import { readFile } from 'node:fs/promises';
import { createToolset, newOutputDir, notesPath } from './tools.ts';
import type { ImageResult } from './tools.ts';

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
- Keep working notes with update_notes. Write them as soon as a task starts, and update them whenever the user gives a goal, instruction or constraint, or you learn something important or finish a step. Record the goal, every user instruction and constraint in the user's words, key repository facts, decisions, progress and next steps. Older conversation gets summarized to save context, and these notes are what guarantees the important points survive. Skip them only for trivial one-step questions.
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
  if (typeof value === 'string') return value;
  // read_file's image result: show what it is, not the base64.
  if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'image' && 'path' in value) {
    const { path, mediaType, bytes } = value as unknown as ImageResult;
    return `[image ${path}, ${mediaType}, ${bytes} bytes]`;
  }
  return JSON.stringify(value) ?? String(value);
}

function preview(value: unknown): string {
  const text = stringify(value);
  return text.length > TRACE_PREVIEW_CHARS ? `${text.slice(0, TRACE_PREVIEW_CHARS)}…` : text;
}

// Full tool output, indented under its trace line so it's easy to tell apart.
function indent(text: string): string {
  return (text || '(empty)').replace(/^/gm, '    ');
}

// Running context size: exact input from the last API call plus estimates for anything added
// since. Before the first call there is nothing exact yet, so the system prompt is estimated too.
let contextNow: number | undefined;

// Env overrides exist so the trigger can be tested with small numbers.
const CONTEXT_WINDOW = Number(process.env.CONTEXT_WINDOW ?? 200_000);
const RESERVED_TOKENS = Number(process.env.RESERVED_TOKENS ?? 17_000);
const COMPACTION_THRESHOLD = CONTEXT_WINDOW - RESERVED_TOKENS;

const overThreshold = (): boolean => contextNow !== undefined && contextNow > COMPACTION_THRESHOLD;

// Summarizes the older messages (see compaction.ts). The system prompt and tools aren't in
// `messages`; they go with every call, so after compaction the model gets them unchanged plus
// the summary and the recent tail. Returns the new messages, or undefined if nothing changed.
async function compaction(
  system: string,
  messages: ModelMessage[],
  outputDir: string,
): Promise<ModelMessage[] | undefined> {
  const before = contextNow;
  // The agent's own notes (update_notes), if it wrote any: they mark what must survive.
  const notes = await readFile(notesPath(outputDir), 'utf8').catch(() => undefined);
  const result = await compact(MODEL, messages, outputDir, notes, notesPath(outputDir));
  if (!result) {
    process.stderr.write(`[compaction] skipped: nothing older than the recent tail to summarize\n`);
    return undefined;
  }
  // `system` isn't added to the messages on purpose: generateText gets it separately on every
  // call and puts it first, so the model sees system prompt -> summary -> recent tail. Adding it
  // here as well would send it twice. Estimated until the next call reports the exact input size.
  contextNow = estimateTokens(system) + jsonTokens(result.messages);
  process.stderr.write(
    `[compaction] summarized ${result.summarizedCount} messages: context_now ${before} -> ~${contextNow}` +
      ` (transcript: ${result.transcriptPath}; notes: ${notes ? `${notes.length} chars` : 'none'})\n`,
  );
  return result.messages;
}

async function runTurn(
  tools: ToolSet,
  system: string,
  history: ModelMessage[],
  prompt: string,
  outputDir: string,
): Promise<string> {
  history.push({ role: 'user', content: prompt });
  contextNow = (contextNow ?? estimateTokens(system)) + estimateTokens(prompt);
  if (overThreshold()) {
    const compacted = await compaction(system, history, outputDir);
    if (compacted) history.splice(0, history.length, ...compacted);
  }

  // Updated after every API call; reported once when the model returns its final answer.
  let last = { input: 0, output: 0, toolResults: 0 };
  // Set when compaction happens mid-turn: the compacted messages, and how many response
  // messages they already include, so `history` can be rebuilt from them at the end.
  let midTurn: { messages: ModelMessage[]; responseCount: number } | undefined;

  const result = await generateText({
    model: MODEL,
    system,
    messages: history,
    tools,
    stopWhen: stepCountIs(MAX_TOOL_STEPS),
    // Runs before every step after the first. Messages returned here replace the step's
    // messages and carry forward to later steps.
    prepareStep: async ({ stepNumber, messages, responseMessages }) => {
      if (stepNumber === 0 || !overThreshold()) return undefined;
      const compacted = await compaction(system, messages, outputDir);
      if (!compacted) return undefined;
      midTurn = { messages: compacted, responseCount: responseMessages.length };
      return { messages: compacted };
    },
    // Each step is one API call. Its input and output counts are exact; the tool results it
    // produced aren't counted until the next call sends them, so estimate those at ~4 chars/token.
    onStepEnd: (step) => {
      const input = step.usage.inputTokens ?? 0;
      const output = step.usage.outputTokens ?? 0;
      const toolResults = step.toolResults.length ? jsonTokens(step.toolResults) : 0;
      contextNow = input + output + toolResults;
      last = { input, output, toolResults };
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
  if (midTurn) {
    // responseMessages still holds everything from this turn, including what was summarized.
    const after = result.responseMessages.slice(midTurn.responseCount);
    history.splice(0, history.length, ...midTurn.messages, ...after);
  } else {
    history.push(...result.responseMessages);
  }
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
  const outputDir = newOutputDir();
  const tools = createToolset(repositoryRoot, outputDir);
  const system = `${SYSTEM_PROMPT}\n\n${repositoryContext}`;
  const history: ModelMessage[] = [];

  if (args.prompt !== undefined) {
    const answer = await runTurn(tools, system, history, args.prompt, outputDir);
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

      const answer = await runTurn(tools, system, history, prompt, outputDir);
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
