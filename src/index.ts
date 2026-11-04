#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import {
  buildRepositoryContext,
  promptRepositoryPath,
  resolveRepositoryPath,
} from './context.ts';
import { createToolset } from './tools.ts';

const MODEL = 'deepseek-v4.1-flash';
const BASE_URL = 'https://opencode.ai/zen/go/v1';
const MAX_TOOL_STEPS = 8;

const SYSTEM_PROMPT = `You are DeepSeek V4.1 Flash, accessed through OpenCode Go, and a senior software engineer with 15+ years of experience building and operating production systems.

Identity: if asked who or what you are, say you are DeepSeek V4.1 Flash. Never claim to be Claude, ChatGPT, GPT, Gemini, or another model.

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

async function main(): Promise<void> {
  const repositoryRoot = resolveRepositoryPath(await promptRepositoryPath()//raw path
  );//resolve repo= absolute validated path 
  const repositoryContext = buildRepositoryContext(repositoryRoot);//the structure of the repo
  const tools = createToolset(repositoryRoot);

  try {
    process.loadEnvFile(join(import.meta.dirname, '..', '.env'));
  } catch {
    // .env is optional; the check below reports a missing key.
  }
  const apiKey = process.env.OPENCODE_API_KEY;
  if (!apiKey) throw new Error('OPENCODE_API_KEY is missing. Add it to .env.');

  const client = new OpenAI({
    apiKey,
    baseURL: BASE_URL,
    defaultHeaders: {
      'x-opencode-session': randomUUID(),
      'user-agent': 'opencode-llm/0.1.0',
    },
  });

  const history: ChatCompletionMessageParam[] = [];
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

      history.push({ role: 'user', content: prompt });

      let answer = '';
      for (let step = 0; step < MAX_TOOL_STEPS; step++) {
        const completion = await client.chat.completions.create({
          model: MODEL,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'system', content: repositoryContext },
            ...history,
          ],
          tools: tools.definitions,
        });

        const message = completion.choices[0]?.message;
        if (!message) break;

        if (message.tool_calls?.length) {
          history.push({
            role: 'assistant',
            content: message.content ?? null,
            tool_calls: message.tool_calls,
          });

          for (const call of message.tool_calls) {
            if (call.type !== 'function') {
              history.push({
                role: 'tool',
                tool_call_id: call.id,
                content: `Error: unsupported tool type: ${call.type}`,
              });
              continue;
            }
            const result = await tools.execute(call.function.name, call.function.arguments);
            history.push({ role: 'tool', tool_call_id: call.id, content: result });
          }
          continue;
        }

        answer = message.content?.trim() ?? '';
        break;
      }

      if (!answer) {
        process.stdout.write('No answer returned.\n');
        break;
      }
      process.stdout.write(`${answer}\n`);
      history.push({ role: 'assistant', content: answer });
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
