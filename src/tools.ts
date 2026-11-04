import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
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

export const WRITE_FILE_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'write_file',
    description:
      'Create or overwrite a text file with the given content. Parent directories are created automatically. Use a path relative to the repository root.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Repository-relative file path, e.g. "src/new-file.ts".',
        },
        content: {
          type: 'string',
          description: 'Full file content.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
};

export const EDIT_FILE_TOOL: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'edit_file',
    description:
      'Edit an existing text file by replacing old_text with new_text. old_text must match exactly and be unique unless replace_all is true. Use a path relative to the repository root.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Repository-relative file path, e.g. "src/index.ts".',
        },
        old_text: {
          type: 'string',
          description: 'Exact text to replace.',
        },//so that less tokens are being used and can have some safety
        new_text: {
          type: 'string',
          description: 'Replacement text.',
        },
        replace_all: {
          type: 'boolean',
          description: 'Replace every occurrence instead of requiring a unique match.',
        },
      },
      required: ['path', 'old_text', 'new_text'],
      additionalProperties: false,
    },
  },
};

export const TOOLS: ChatCompletionTool[] = [READ_FILE_TOOL, WRITE_FILE_TOOL, EDIT_FILE_TOOL];

export interface Toolset {
  definitions: ChatCompletionTool[];
  execute(name: string, rawArguments: string): Promise<string>;
}

/**
 * Each toolset is bound to one repository root and holds no other shared
 * mutable state. Create one per agent/session. execute() is async, so
 * independent calls can be awaited concurrently; writes to the same path
 * are not coordinated.
 */
export function createToolset(root: string): Toolset {
  return {
    definitions: TOOLS,
    async execute(name: string, rawArguments: string): Promise<string> {
      switch (name) {
        case 'read_file':
          return readFileTool(root, rawArguments);
        case 'write_file':
          return writeFileTool(root, rawArguments);
        case 'edit_file':
          return editFileTool(root, rawArguments);
        default:
          return `Error: unknown tool: ${name}`;
      }
    },
  };
}

export async function readFileTool(root: string, rawArguments: string): Promise<string> {
  try {
    const args = parseArguments(rawArguments);
    const target = resolveInsideRepository(root, args.path);
    const stats = await stat(target);
    if (!stats.isFile()) throw new Error(`not a file: ${requestedPath(args.path)}`);
    if (stats.size > MAX_FILE_BYTES) {
      throw new Error(`file is too large (max ${MAX_FILE_BYTES} bytes): ${requestedPath(args.path)}`);
    }

    const content = await readFile(target, 'utf8');
    if (content.includes('\0')) throw new Error(`not a text file: ${requestedPath(args.path)}`);
    return content.length > MAX_CONTENT_CHARS
      ? `${content.slice(0, MAX_CONTENT_CHARS)}\n... (truncated)`
      : content;
  } catch (error) {
    return `Error: ${messageOf(error)}`;
  }
}

export async function writeFileTool(root: string, rawArguments: string): Promise<string> {
  try {
    const args = parseArguments(rawArguments);
    const target = resolveInsideRepository(root, args.path);
    if (typeof args.content !== 'string') throw new Error('"content" must be a string');
    if (Buffer.byteLength(args.content, 'utf8') > MAX_FILE_BYTES) {
      throw new Error(`content is too large (max ${MAX_FILE_BYTES} bytes)`);
    }
    const existing = await stat(target).catch(() => null);
    if (existing?.isDirectory()) {
      throw new Error(`not a file: ${requestedPath(args.path)}`);
    }

    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, args.content, 'utf8');
    return `Wrote ${Buffer.byteLength(args.content, 'utf8')} bytes to ${relative(root, target)}.`;
  } catch (error) {
    return `Error: ${messageOf(error)}`;
  }
}

export async function editFileTool(root: string, rawArguments: string): Promise<string> {
  try {
    const args = parseArguments(rawArguments);
    const target = resolveInsideRepository(root, args.path);
    if (typeof args.old_text !== 'string' || args.old_text.length === 0) {
      throw new Error('"old_text" must be a non-empty string');
    }
    if (typeof args.new_text !== 'string') throw new Error('"new_text" must be a string');
    const replaceAll = args.replace_all === true;
    const label = requestedPath(args.path);

    const stats = await stat(target);
    if (!stats.isFile()) throw new Error(`not a file: ${label}`);
    if (stats.size > MAX_FILE_BYTES) {
      throw new Error(`file is too large (max ${MAX_FILE_BYTES} bytes): ${label}`);
    }

    const content = await readFile(target, 'utf8');
    if (content.includes('\0')) throw new Error(`not a text file: ${label}`);
    if (!content.includes(args.old_text)) throw new Error('"old_text" was not found');

    let updated: string;
    let replacements: number;
    if (replaceAll) {
      const parts = content.split(args.old_text);
      updated = parts.join(args.new_text);
      replacements = parts.length - 1;
    } else {
      const index = content.indexOf(args.old_text);
      if (content.indexOf(args.old_text, index + args.old_text.length) !== -1) {
        throw new Error('"old_text" matches multiple times; add more context or set replace_all to true');
      }
      updated = content.slice(0, index) + args.new_text + content.slice(index + args.old_text.length);
      replacements = 1;
    }

    if (Buffer.byteLength(updated, 'utf8') > MAX_FILE_BYTES) {
      throw new Error(`updated file is too large (max ${MAX_FILE_BYTES} bytes)`);
    }
    await writeFile(target, updated, 'utf8');
    return `Edited ${relative(root, target)} (${replacements} replacement${replacements === 1 ? '' : 's'}).`;
  } catch (error) {
    return `Error: ${messageOf(error)}`;
  }
}

function parseArguments(rawArguments: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    throw new Error('invalid JSON arguments');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('arguments must be a JSON object');
  }
  // JSON object keys are strings; each tool validates the fields it uses.
  return parsed as Record<string, unknown>;
}

function resolveInsideRepository(root: string, requestedPath: unknown): string {
  if (typeof requestedPath !== 'string' || requestedPath.trim().length === 0) {
    throw new Error('"path" must be a non-empty string');
  }

  const target = resolve(root, requestedPath);
  const relativePath = relative(root, target);
  if (
    !relativePath ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error('path must be inside the repository');
  }
  if (basename(target) === '.env') throw new Error('access to .env files is blocked');
  if (relativePath.split(sep)[0] === '.git') throw new Error('access to .git is blocked');
  return target;
}

function requestedPath(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
