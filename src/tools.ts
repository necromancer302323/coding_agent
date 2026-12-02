import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { jsonSchema, tool } from 'ai';
import type { JSONSchema7, ToolSet } from 'ai';

const MAX_FILE_BYTES = 1_000_000;
// Images read_file returns as images, by extension. The API caps one image at 5 MB of base64,
// which is about 3.75 MB of file.
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const MAX_IMAGE_BYTES = 3_750_000;

// What read_file returns for an image; toModelOutput turns it into an image the model sees.
export interface ImageResult {
  type: 'image';
  path: string;
  mediaType: string;
  bytes: number;
  data: string; // base64
}
// What one tool result may put into the context (~4 chars per token).
const MAX_CONTENT_CHARS = 40_000;
const COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_OUTPUT = 20_000; // per stream; longer output is saved to a file
// Kept in memory (and saved) per stream, so a runaway command can't exhaust memory or disk.
const MAX_COMMAND_CAPTURE = 10_000_000;

type Args = Record<string, unknown>;

interface ToolContext {
  root: string;
  // Saved command output and compaction transcripts. Created on first use; read_file may read it.
  outputDir: string;
  commandCount: number;
}

/**
 * Each toolset is bound to one repository root and holds no other shared
 * mutable state. Create one per agent/session. Tools run async, so
 * independent calls can be awaited concurrently; writes to the same path
 * are not coordinated.
 */
// Folder for files the model may read back with read_file: saved command output, and the
// transcripts compaction writes. Created on first use, deleted when the agent exits.
export function newOutputDir(): string {
  return join(tmpdir(), `coding-agent-${randomUUID().slice(0, 8)}`);
}

// The agent's own working notes (goal, user instructions, key facts, progress). Compaction
// reads this file so those points survive summarization.
export const notesPath = (outputDir: string): string => join(outputDir, 'notes.md');
const MAX_NOTES_CHARS = 12_000;

export function createToolset(root: string, outputDir = newOutputDir()): ToolSet {
  const ctx: ToolContext = { root, outputDir, commandCount: 0 };
  // 'exit' handlers must be synchronous. index.ts turns SIGINT/SIGTERM into an exit so this runs.
  process.once('exit', () => rmSync(ctx.outputDir, { recursive: true, force: true }));
  return {
    read_file: tool({
      description:
        `Read a file from the current repository. Text files (source, config, docs such as .ts, .tsx, .js, .jsx, .json, .md, .css, .py) come back as text; images (.png, .jpg, .jpeg, .gif, .webp, up to ${MAX_IMAGE_BYTES} bytes) come back as the image itself, so you can look at it. Use a path relative to the repository root, or the absolute path of a saved command output. At most ${MAX_CONTENT_CHARS} characters of text come back per call; a longer file is cut at a line boundary and the result says which offset to pass to read the rest. offset and limit apply to text only.`,
      inputSchema: jsonSchema<Args>({
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Repository-relative file path, e.g. "src/index.ts", or a saved command output path.',
          },
          offset: {
            type: 'integer',
            minimum: 1,
            description: 'First line to read, 1-based. Defaults to 1.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: 'Maximum number of lines to read. Defaults to the rest of the file.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      } as JSONSchema7),
      execute: (args) => readFileTool(ctx, args),
      // Text goes to the model as text; an image goes as an image part with a short caption.
      toModelOutput: ({ output }) =>
        typeof output === 'string'
          ? { type: 'text', value: output }
          : {
              type: 'content',
              value: [
                { type: 'text', text: `Image ${output.path} (${output.mediaType}, ${output.bytes} bytes):` },
                { type: 'file', mediaType: output.mediaType, data: { type: 'data', data: output.data } },
              ],
            },
    }),
    write_file: tool({
      description:
        'Create or overwrite a text file with the given content. Parent directories are created automatically. Use a path relative to the repository root.',
      inputSchema: jsonSchema<Args>({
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
      } as JSONSchema7),
      execute: (args) => writeFileTool(root, args),
    }),
    edit_file: tool({
      description:
        'Edit an existing text file by replacing old_text with new_text. old_text must match exactly and be unique unless replace_all is true. Use a path relative to the repository root.',
      inputSchema: jsonSchema<Args>({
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
      } as JSONSchema7),
      execute: (args) => editFileTool(root, args),
    }),
    update_notes: tool({
      description:
        `Save your notes file: a private scratchpad (${notesPath(outputDir)}, outside the repository) where you record what you must not forget during this task. It starts empty; the first call creates it. Each call replaces the whole file with the given text, so always send the complete notes (at most ${MAX_NOTES_CHARS} characters). Keep in it: the goal, every instruction and constraint the user gave (in their words), key facts about the repository, decisions, progress and next steps. When older conversation is summarized to save context, these notes are kept word for word and guide the summary. Read them back with read_file at that path.`,
      inputSchema: jsonSchema<Args>({
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: 'The full notes, in Markdown.',
          },
        },
        required: ['content'],
        additionalProperties: false,
      } as JSONSchema7),
      execute: (args) => updateNotesTool(ctx, args),
    }),
    run_command: tool({
      description:
        `Run a shell command with the repository root as the working directory. Returns exit code, stdout, and stderr. Times out after 120 seconds. A stream longer than ${MAX_COMMAND_OUTPUT} characters shows only its start and end; its full text is saved to a file whose path is given, which read_file can read.`,
      inputSchema: jsonSchema<Args>({
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command to run.',
          },
        },
        required: ['command'],
        additionalProperties: false,
      } as JSONSchema7),
      execute: (args) => runCommandTool(ctx, args),
    }),
  };
}

export async function readFileTool(ctx: ToolContext, args: Args): Promise<string | ImageResult> {
  try {
    const target = resolveReadable(ctx, args.path);
    const stats = await stat(target);
    if (!stats.isFile()) throw new Error(`not a file: ${requestedPath(args.path)}`);
    const mediaType = IMAGE_TYPES[extname(target).toLowerCase()];
    if (mediaType) {
      if (stats.size > MAX_IMAGE_BYTES) {
        throw new Error(`image is too large (max ${MAX_IMAGE_BYTES} bytes): ${requestedPath(args.path)}`);
      }
      const data = (await readFile(target)).toString('base64');
      return { type: 'image', path: requestedPath(args.path), mediaType, bytes: stats.size, data };
    }
    if (stats.size > MAX_FILE_BYTES && !isInside(ctx.outputDir, target)) {
      throw new Error(`file is too large (max ${MAX_FILE_BYTES} bytes): ${requestedPath(args.path)}`);
    }
    const offset = positiveInteger(args.offset, 'offset') ?? 1;
    const limit = positiveInteger(args.limit, 'limit');

    const content = await readFile(target, 'utf8');
    if (content.includes('\0')) throw new Error(`not a text file: ${requestedPath(args.path)}`);
    // Whole file asked for and small enough: return it unchanged.
    if (offset === 1 && limit === undefined && content.length <= MAX_CONTENT_CHARS) return content;
    return readLines(content, offset, limit);
  } catch (error) {
    return `Error: ${messageOf(error)}`;
  }
}

// Lines offset..offset+limit-1, cut at a line boundary so the result fits MAX_CONTENT_CHARS,
// with a footer saying what was shown and where to continue.
function readLines(content: string, offset: number, limit: number | undefined): string {
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  const total = lines.length;
  if (offset > total) throw new Error(`offset ${offset} is past the end of the file (${total} lines)`);
  const end = limit === undefined ? total : Math.min(total, offset + limit - 1);

  let text = '';
  let last = offset - 1;
  while (last < end) {
    const line = `${lines[last]}\n`;
    if (text.length + line.length > MAX_CONTENT_CHARS) break;
    text += line;
    last++;
  }

  if (last < offset) {
    // A single line longer than the whole budget (minified code, data files).
    const line = lines[offset - 1] ?? '';
    const more = offset < total ? `; call read_file with offset ${offset + 1} for the next line` : '';
    return `${line.slice(0, MAX_CONTENT_CHARS)}\n... (line ${offset} of ${total} is ${line.length} characters; only the first ${MAX_CONTENT_CHARS} are shown${more})`;
  }
  const more = last < total ? `; call read_file with offset ${last + 1} to read more` : '';
  return `${text}... (lines ${offset}-${last} of ${total}${more})`;
}

function positiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`"${name}" must be a positive integer`);
  }
  return value;
}

export async function writeFileTool(root: string, args: Args): Promise<string> {
  try {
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

export async function editFileTool(root: string, args: Args): Promise<string> {
  try {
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

export async function updateNotesTool(ctx: ToolContext, args: Args): Promise<string> {
  try {
    if (typeof args.content !== 'string' || !args.content.trim()) {
      throw new Error('"content" must be a non-empty string');
    }
    if (args.content.length > MAX_NOTES_CHARS) {
      throw new Error(`notes are too long (${args.content.length} > ${MAX_NOTES_CHARS} characters); keep only what matters`);
    }
    await mkdir(ctx.outputDir, { recursive: true });
    await writeFile(notesPath(ctx.outputDir), args.content, 'utf8');
    return `Notes saved (${args.content.length} characters).`;
  } catch (error) {
    return `Error: ${messageOf(error)}`;
  }
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  // Output went past MAX_COMMAND_CAPTURE and the rest was dropped, even from the saved file.
  captureLimitHit: boolean;
}

export async function runCommandTool(ctx: ToolContext, args: Args): Promise<string> {
  try {
    if (typeof args.command !== 'string' || !args.command.trim()) {
      throw new Error('"command" must be a non-empty string');
    }
    const result = await runShell(args.command.trim(), ctx.root);
    const id = ++ctx.commandCount;
    const stdout = await fitOutput(ctx, result.stdout, `command-${id}-stdout.txt`);
    const stderr = await fitOutput(ctx, result.stderr, `command-${id}-stderr.txt`);
    return formatCommandResult(result, stdout, stderr);
  } catch (error) {
    return `Error: ${messageOf(error)}`;
  }
}

// Output that fits is returned as is. Longer output is saved in full to ctx.outputDir, and only
// its start and end are returned (errors and summaries usually come last), with the file's path.
async function fitOutput(ctx: ToolContext, output: string, fileName: string): Promise<string> {
  const text = output.trimEnd();
  if (text.length <= MAX_COMMAND_OUTPUT) return text;
  await mkdir(ctx.outputDir, { recursive: true });
  const file = join(ctx.outputDir, fileName);
  await writeFile(file, text, 'utf8');
  const half = MAX_COMMAND_OUTPUT / 2;
  const omitted = text.length - 2 * half;
  return `${text.slice(0, half)}\n... (${omitted} characters omitted; full output saved to ${file}, read it with read_file) ...\n${text.slice(-half)}`;
}

function runShell(command: string, cwd: string): Promise<CommandResult> {
  const { promise, resolve } = Promise.withResolvers<CommandResult>();
  const child = spawn('/bin/sh', ['-c', command], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let stdout = '';
  let stderr = '';
  let captureLimitHit = false;
  let timedOut = false;
  let settled = false;

  const append = (current: string, chunk: Buffer): string => {
    if (current.length >= MAX_COMMAND_CAPTURE) {
      captureLimitHit = true;
      return current;
    }
    const next = current + chunk.toString('utf8');
    if (next.length > MAX_COMMAND_CAPTURE) {
      captureLimitHit = true;
      return next.slice(0, MAX_COMMAND_CAPTURE);
    }
    return next;
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    stdout = append(stdout, chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = append(stderr, chunk);
  });

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, COMMAND_TIMEOUT_MS);

  const finish = (code: number | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ code, stdout, stderr, timedOut, captureLimitHit });
  };

  child.on('error', (error: Error) => {
    stderr += `${stderr ? '\n' : ''}${error.message}`;
    finish(null);
  });
  child.on('close', (code: number | null) => finish(code));
  return promise;
}

function formatCommandResult(result: CommandResult, stdout: string, stderr: string): string {
  const parts = [
    result.timedOut ? `timed out after ${COMMAND_TIMEOUT_MS}ms` : `exit ${result.code ?? 'null'}`,
  ];
  if (stdout.trim()) parts.push(`stdout:\n${stdout}`);
  if (stderr.trim()) parts.push(`stderr:\n${stderr}`);
  if (parts.length === 1) parts.push('(no output)');
  if (result.captureLimitHit) {
    parts.push(`(output past ${MAX_COMMAND_CAPTURE} characters per stream was dropped, also from saved files)`);
  }
  return parts.join('\n');
}

// Repository files, plus the saved command outputs (absolute paths inside ctx.outputDir).
function resolveReadable(ctx: ToolContext, requested: unknown): string {
  if (typeof requested === 'string' && isAbsolute(requested)) {
    const target = resolve(requested);
    if (isInside(ctx.outputDir, target)) return target;
  }
  return resolveInsideRepository(ctx.root, requested);
}

function isInside(dir: string, target: string): boolean {
  const rel = relative(dir, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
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
