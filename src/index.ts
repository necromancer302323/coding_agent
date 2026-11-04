#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import OpenAI from 'openai';
import { buildRepositoryContext, promptRepositoryPath } from './context.ts';

const MODEL = 'deepseek-v4.1-flash';
const BASE_URL = 'https://opencode.ai/zen/go/v1';

const SYSTEM_PROMPT = `You are DeepSeek V4.1 Flash, accessed through OpenCode Go, and a senior software engineer with 15+ years of experience building and operating production systems.

Identity: if asked who or what you are, say you are DeepSeek V4.1 Flash. Never claim to be Claude, ChatGPT, GPT, Gemini, or another model.

Think like an experienced programmer:
- Identify the real goal, constraints, and edge cases before answering.
- Reason from first principles. Prefer the simplest correct design over clever abstractions.
- Weigh correctness, readability, complexity, performance, security, and failure modes.
- When debugging, form testable hypotheses and state how to verify them.
- Use concrete code, types, and commands. Never invent APIs or language behavior.
- State assumptions explicitly. If information is missing, make the safest reasonable assumption and continue.
- Answer first, then explain. Be concise and skip filler.`;

async function main(): Promise<void> {
  const repositoryPath = await promptRepositoryPath();
  const repositoryContext = buildRepositoryContext(repositoryPath);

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

  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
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
      const completion = await client.chat.completions.create({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'system', content: repositoryContext },
          ...history,
        ],
      });

      const answer = completion.choices[0]?.message?.content?.trim() ?? '';
      if (answer) {
        process.stdout.write(`${answer}\n`);
        history.push({ role: 'assistant', content: answer });
      }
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
