import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type { ChatCompletionTool } from 'openai/resources/chat/completions';

const MAX_FILE_BYTES = 1_000_000;
const MAX_CONTENT_CHARS = 100_000;

export const READ_FILE_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'read_file',
    description:
      'Read a text file from the current repository and return its contents. Works for source, config, and docs such as .ts, .tsx, .js, .jsx, .json, .md, .css, .py. Use a path relative to the repository root.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Repository-relative file path, e.g. "src/index.ts".',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
};

export function readFileTool(root: string, rawArguments: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return 'Error: invalid JSON arguments. Expected {"path": "<repository-relative path>"}.';
  }

  let requestedPath: unknown;
  if (parsed !== null && typeof parsed === 'object' && 'path' in parsed) {
    requestedPath = parsed.path;
  }
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
    return 'Error: "path" must be a non-empty string.';
  }

  const target = resolve(root, requestedPath);
  const relativePath = relative(root, target);
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    return 'Error: path must be inside the repository.';
  }
  if (basename(target) === '.env') {
    return 'Error: reading .env files is blocked.';
  }

  try {
    const stats = statSync(target);
    if (!stats.isFile()) return `Error: not a file: ${requestedPath}`;
    if (stats.size > MAX_FILE_BYTES) {
      return `Error: file is too large (max ${MAX_FILE_BYTES} bytes): ${requestedPath}`;
    }

    const content = readFileSync(target, 'utf8');
    if (content.includes('\0')) return `Error: not a text file: ${requestedPath}`;
    return content.length > MAX_CONTENT_CHARS
      ? `${content.slice(0, MAX_CONTENT_CHARS)}\n... (truncated)`
      : content;
  } catch (error) {
    return `Error: could not read ${requestedPath}: ${error instanceof Error ? error.message : String(error)}`;
  }
}
