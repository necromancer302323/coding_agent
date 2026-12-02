import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateText } from 'ai';
import type { LanguageModel, ModelMessage } from 'ai';

// Compaction: when the conversation gets close to the context limit, the older part of it is
// replaced by a summary written by a separate summarizer call, and the newest ~2K tokens are
// kept word for word. The full text of what was summarized is saved to a file the model can
// open with read_file.
//
// The system prompt (instructions + repository context) and the tool definitions are not part
// of the messages: they are sent fresh with every call, so they are never summarized and stay
// exactly as written after a compaction.

// Env override so compaction can be tested with small numbers.
export const KEEP_RECENT_TOKENS = Number(process.env.KEEP_RECENT_TOKENS ?? 2_000);

// Each tool result is cut to this many characters in the summarizer's input; the saved
// transcript keeps them in full.
const SUMMARY_INPUT_TOOL_CHARS = 4_000;

const SUMMARY_TAG = '<conversation-summary>';

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

// An image costs about (width x height) / 750 tokens, at most ~1.6K once the API scales it down.
// Its base64 text would count far more, so images are counted at that cap instead.
const IMAGE_TOKENS = 1_600;
const isImage = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && 'mediaType' in value &&
  typeof value.mediaType === 'string' && value.mediaType.startsWith('image/');

/** Estimated tokens of any JSON value (messages, tool results), with images at IMAGE_TOKENS. */
export function jsonTokens(value: unknown): number {
  let images = 0;
  const text = JSON.stringify(value, (_key, v: unknown) => (isImage(v) ? (images++, '[image]') : v)) ?? '';
  return estimateTokens(text) + images * IMAGE_TOKENS;
}
const messageTokens = (message: ModelMessage): number => jsonTokens(message.content);

const SUMMARIZER_PROMPT = `You summarize the earlier part of a conversation between a user and an AI coding agent, so the agent can keep working with the summary in place of the full history. The agent's system prompt and tool definitions are sent separately and are not part of this summary; do not describe them.

Write for the agent itself, which will continue the work. Be complete and specific: anything left out is lost to it. Keep these in full detail:

1. **Goal**: the user's overall objective and the task currently in progress, in the user's own words where possible. If the goal changed during the conversation, give the latest one and note what it replaced.
2. **User instructions and constraints**: every instruction, preference, restriction, requirement and correction the user gave, including ones mentioned in passing. Quote them or stay very close to the wording. Never drop or soften one.
3. **Repository knowledge**: what was learned about the repository: relevant files and their roles, structure, key functions and types, conventions, how to build, run and test, and the environment.
4. **Work done**: changes made (which files, what changed and why), commands run and results that matter, decisions taken and their reasons, approaches that failed and why.
5. **Current state and next steps**: what is finished, what is half done, unresolved errors, and what the agent was about to do next.
6. **Exact references**: file paths, function names, commands, error messages, IDs, URLs and values that may be needed again.

If the conversation already starts with a summary of an even earlier part, merge its content into yours; don't drop anything from it.

The agent may also have kept its own working notes; if so they are given before the conversation. They list what the agent itself judged most important. Every goal, instruction, constraint and fact in them must appear in your summary. Where the conversation is newer than the notes, follow the conversation and say what changed.

Do not invent anything that isn't in the conversation. Use headings and bullet points. Output only the summary.`;

export interface CompactionResult {
  messages: ModelMessage[];
  transcriptPath: string;
  summarizedCount: number;
}

/**
 * Index of the first message to keep word for word: the newest whole messages that fit in
 * KEEP_RECENT_TOKENS (always at least the newest one, even if it alone is bigger). If the kept
 * part starts with a tool result, the assistant message holding its tool call is kept too, so
 * no result is left without its call. Everything before that index gets summarized.
 */
export function keepFrom(messages: ModelMessage[], keepTokens = KEEP_RECENT_TOKENS): number {
  if (messages.length === 0) return 0;
  let start = messages.length - 1;
  let tokens = messageTokens(messages[start]!);
  while (start > 0 && tokens + messageTokens(messages[start - 1]!) <= keepTokens) {
    start--;
    tokens += messageTokens(messages[start]!);
  }
  while (start > 0 && messages[start]!.role === 'tool') start--;
  return start;
}

const isSummary = (message: ModelMessage): boolean =>
  message.role === 'user' && typeof message.content === 'string' && message.content.startsWith(SUMMARY_TAG);

/**
 * Summarizes everything before the kept tail. Returns undefined when there is nothing new to
 * summarize (the head is empty or only an earlier summary), so it can't loop on itself.
 */
export async function compact(
  model: LanguageModel,
  messages: ModelMessage[],
  outputDir: string,
  notes?: string,
  notesFile?: string,
): Promise<CompactionResult | undefined> {
  const start = keepFrom(messages);
  const head = messages.slice(0, start);
  if (head.length === 0 || (head.length === 1 && isSummary(head[0]!))) return undefined;

  await mkdir(outputDir, { recursive: true });
  const transcriptPath = join(outputDir, `conversation-${Date.now()}.md`);
  await writeFile(transcriptPath, render(head), 'utf8');

  const { text } = await generateText({
    model,
    system: SUMMARIZER_PROMPT,
    prompt:
      (notes ? `The agent's working notes (everything in them must be kept):\n\n${notes}\n\n---\n\n` : '') +
      `Conversation to summarize, oldest first:\n\n${render(head, SUMMARY_INPUT_TOOL_CHARS)}`,
  });

  const summary: ModelMessage = {
    role: 'user',
    content:
      `${SUMMARY_TAG}\nThe earlier part of this conversation was compacted to save context. Summary:\n\n` +
      `${text.trim()}\n\n` +
      (notes
        ? `Your working notes, unchanged (${notesFile}; keep updating them with update_notes):\n\n${notes}\n\n`
        : '') +
      `The full text of that part, including complete tool results, is saved at ${transcriptPath}. ` +
      `Read it with read_file (use offset/limit to page) if you need details the summary leaves out.\n` +
      `</conversation-summary>`,
  };
  return { messages: [summary, ...messages.slice(start)], transcriptPath, summarizedCount: head.length };
}

// Readable transcript. With maxToolChars, long tool results are cut (for the summarizer's input);
// without it everything is kept (for the saved file).
function render(messages: ModelMessage[], maxToolChars?: number): string {
  const cut = (text: string): string =>
    maxToolChars !== undefined && text.length > maxToolChars
      ? `${text.slice(0, maxToolChars)}\n... (${text.length - maxToolChars} more characters in the saved transcript)`
      : text;

  return messages
    .map((message) => {
      const parts =
        typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content;
      const body = parts
        .map((part): string => {
          switch (part.type) {
            case 'text':
              return part.text;
            case 'reasoning':
              return '';
            case 'tool-call':
              return `[tool call ${part.toolName} ${part.toolCallId}] ${JSON.stringify(part.input)}`;
            case 'tool-result': {
              const output = part.output;
              const value =
                output.type === 'content'
                  ? output.value.map((p) => (p.type === 'text' ? p.text : isImage(p) ? '[image]' : `[${p.type}]`)).join('\n')
                  : 'value' in output && typeof output.value === 'string'
                    ? output.value
                    : JSON.stringify('value' in output ? output.value : output);
              return `[tool result ${part.toolName} ${part.toolCallId}]\n${cut(value)}`;
            }
            default:
              return `[${part.type}]`;
          }
        })
        .filter(Boolean)
        .join('\n');
      return `## ${message.role}\n${body}`;
    })
    .join('\n\n');
}
