import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

const MAX_FILES = 1000;
const MAX_TREE_CHARS = 30_000;
const MAX_DEPTH = 12;
const SKIP_DIRS: Record<string, true> = {
  '.git': true,
  '.gradle': true,
  '.idea': true,
  '.mypy_cache': true,
  '.next': true,
  '.nuxt': true,
  '.pytest_cache': true,
  '.svelte-kit': true,
  '.turbo': true,
  '.venv': true,
  '.cache': true,
  __pycache__: true,
  build: true,
  coverage: true,
  dist: true,
  node_modules: true,
  out: true,
  target: true,
  vendor: true,
  venv: true,
};
const SKIP_FILES: Record<string, true> = {
  '.DS_Store': true,
  'Thumbs.db': true,
};

type TreeNode = Map<string, TreeNode>;

interface FileList {
  files: string[];
  truncated: boolean;
}

export async function promptRepositoryPath(): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error('An interactive terminal is required for the prompts.');
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let repositoryPath = '';
    while (!repositoryPath) {
      repositoryPath = (await rl.question('Repository path: ')).trim();
    }
    return repositoryPath;
  } finally {
    rl.close();
  }
}

export function resolveRepositoryPath(repositoryPath: string): string {
  const expanded =
    repositoryPath === '~'
      ? homedir()
      : repositoryPath.startsWith('~/')
        ? join(homedir(), repositoryPath.slice(2))
        : repositoryPath;
  const root = resolve(expanded);

  let isDirectory = false;
  try {
    isDirectory = statSync(root).isDirectory();
  } catch {
    throw new Error(`Path does not exist: ${root}`);
  }
  if (!isDirectory) throw new Error(`Not a directory: ${root}`);
  return root;
}

export function buildRepositoryContext(root: string): string {
  return (
    `The current repository is ${root}.\n\n` +
    `Repository structure:\n<repository_structure>\n${repositoryTree(root)}\n</repository_structure>\n\n` +
    'Use this structure as context. Do not assume files or directories that are not listed.'
  );
}

function repositoryTree(root: string): string {
  const { files, truncated } = gitFiles(root) ?? walkFiles(root);
  if (files.length === 0) return '(empty)';

  const tree: TreeNode = new Map();
  for (const file of files.slice(0, MAX_FILES)) {
    let node = tree;
    for (const part of file.split(/[\\/]+/).filter(Boolean)) {
      let child = node.get(part);
      if (!child) {
        child = new Map();
        node.set(part, child);
      }
      node = child;
    }
  }

  let text = renderTree(tree, 0).join('\n');
  if (truncated || files.length > MAX_FILES) {
    text += `\n... (structure truncated at ${MAX_FILES} files)`;
  }
  if (text.length > MAX_TREE_CHARS) {
    text = `${text.slice(0, MAX_TREE_CHARS)}\n... (structure truncated)`;
  }
  return text;
}

function gitFiles(root: string): FileList | null {
  try {
    const output = execFileSync(
      'git',
      ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard'],
      { encoding: 'utf8', maxBuffer: 5_000_000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const files = output.split('\n').map((line) => line.trim()).filter(Boolean);
    return { files, truncated: files.length > MAX_FILES };
  } catch {
    return null;
  }
}

function walkFiles(root: string): FileList {
  const files: string[] = [];
  let truncated = false;

  const walk = (directory: string, prefix: string, depth: number): void => {
    if (files.length >= MAX_FILES) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.length >= MAX_FILES) {
        truncated = true;
        return;
      }
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS[entry.name]) continue;
        if (depth >= MAX_DEPTH) {
          truncated = true;
          continue;
        }
        walk(join(directory, entry.name), relative, depth + 1);
      } else if (entry.isFile() && !SKIP_FILES[entry.name]) {
        files.push(relative);
      }
    }
  };

  walk(root, '', 0);
  return { files, truncated };
}

function renderTree(node: TreeNode, depth: number): string[] {
  const entries = [...node.entries()].sort(([a, aNode], [b, bNode]) => {
    const aDirectory = aNode.size > 0;
    const bDirectory = bNode.size > 0;
    if (aDirectory !== bDirectory) return aDirectory ? -1 : 1;
    return a.localeCompare(b);
  });

  const lines: string[] = [];
  for (const [name, child] of entries) {
    const isDirectory = child.size > 0;
    lines.push(`${'  '.repeat(depth)}${name}${isDirectory ? '/' : ''}`);
    if (isDirectory) lines.push(...renderTree(child, depth + 1));
  }
  return lines;
}
