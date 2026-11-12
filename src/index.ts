#!/usr/bin/env node
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import Anthropic from '@anthropic-ai/sdk';
import {
  buildRepositoryContext,
  promptRepositoryPath,
  resolveRepositoryPath,
} from './context.ts';
import { createToolset } from './tools.ts';
import type { Toolset } from './tools.ts';

const DEFAULT_MODEL = 'claude-opus-5-5';
const MAX_TOKENS = 16000;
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

const USAGE = `Usage: opencode-llm [--repo <path>] [--prompt <text>]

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

async function runTurn(
  client: Anthropic,
  model: string,
  tools: Toolset,
  repositoryContext: string,
  history: Anthropic.MessageParam[],
  prompt: string,
): Promise<string> {
  history.push({ role: 'user', content: prompt });

  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const response = await client.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      cache_control: { type: 'ephemeral' },
      system: [
        { type: 'text', text: SYSTEM_PROMPT },
        { type: 'text', text: repositoryContext },
      ],
      messages: history,
      tools: tools.definitions,
    });

    if (response.stop_reason === 'tool_use') {
      // Keep the full content so thinking blocks are passed back unchanged.
      history.push({ role: 'assistant', content: response.content });

      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue;
        const result = await tools.execute(block.name, JSON.stringify(block.input));
        results.push({ type: 'tool_result', tool_use_id: block.id, content: result });
      }
      history.push({ role: 'user', content: results });
      continue;
    }

    if (response.stop_reason !== 'end_turn') {
      process.stderr.write(`Model stopped: ${response.stop_reason}\n`);
    }

    const answer = response.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('')
      .trim();
    if (answer) history.push({ role: 'assistant', content: response.content });
    return answer;
  }

  process.stderr.write(`Stopped after ${MAX_TOOL_STEPS} tool steps.\n`);
  return '';
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.prompt !== undefined && args.repo === undefined) {
    throw new Error('--prompt requires --repo.');
  }

  const repositoryRoot = resolveRepositoryPath(
    args.repo ?? (await promptRepositoryPath()),
  );
  const repositoryContext = buildRepositoryContext(repositoryRoot);
  const tools = createToolset(repositoryRoot);

  try {
    process.loadEnvFile(join(import.meta.dirname, '..', '.env'));
  } catch {
    // .env is optional; the check below reports a missing key.
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is missing. Add it to .env.');

  const client = new Anthropic({ apiKey });
  const model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;

  const history: Anthropic.MessageParam[] = [];

  if (args.prompt !== undefined) {
    const answer = await runTurn(client, model, tools, repositoryContext, history, args.prompt);
    if (!answer) {
      process.stdout.write('No answer returned.\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${answer}\n`);
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });

  try {
    let turns = 0;
    for (;;) {
      let prompt: string;
      try {
        prompt = (
          await rl.question(turns === 0 ? 'Prompt: ' : 'Prompt (empty to exit): ')
        ).trim();
      } catch {
        break;
      }
      if (!prompt) {
        if (turns === 0) continue;
        break;
      }

      const answer = await runTurn(client, model, tools, repositoryContext, history, prompt);
      if (!answer) {
        process.stdout.write('No answer returned.\n');
        break;
      }
      process.stdout.write(`${answer}\n`);
      turns++;
    }
  } finally {
    rl.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
