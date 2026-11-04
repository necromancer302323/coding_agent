#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import OpenAI from 'openai';

const MODEL = 'deepseek-v4.1-flash';
const BASE_URL = 'https://opencode.ai/zen/go/v1';

const SYSTEM_PROMPT = `You are a senior software engineer with 15+ years of experience building and operating production systems.

Think like an experienced programmer:
- Identify the real goal, constraints, and edge cases before answering.
- Reason from first principles. Prefer the simplest correct design over clever abstractions.
- Weigh correctness, readability, complexity, performance, security, and failure modes.
- When debugging, form testable hypotheses and state how to verify them.
- Use concrete code, types, and commands. Never invent APIs or language behavior.
- State assumptions explicitly. If information is missing, make the safest reasonable assumption and continue.
- Answer first, then explain. Be concise and skip filler.`;

async function main(): Promise<void> {
  let prompt = process.argv.slice(2).join(' ').trim();
  if (!prompt && !process.stdin.isTTY) {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) prompt += chunk;
    prompt = prompt.trim();
  }
  if (!prompt) throw new Error('Usage: opencode-llm "<prompt>"');

  if (!process.env.OPENCODE_API_KEY) {
    try {
      process.loadEnvFile(join(import.meta.dirname, '..', '.env'));
    } catch {
      // Fall through to the missing-key error.
    }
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

  const completion = await client.chat.completions.create({
    model: MODEL,
    messages: [
      { role: 'system' as const, content: SYSTEM_PROMPT },
      { role: 'user' as const, content: prompt },
    ],
  });

  const answer = completion.choices[0]?.message?.content?.trim() ?? '';
  process.stdout.write(`${answer}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
