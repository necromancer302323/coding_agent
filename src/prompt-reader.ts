import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
// How long a possible start of a paste marker (e.g. a lone Esc) is held back
// before it's passed on as ordinary typing.
const MARKER_WAIT_MS = 50;

export interface PromptReader {
  /** Resolves with the next submitted prompt, or null once input closes. */
  ask(label: string): Promise<string | null>;
  close(): void;
}

type TtyInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};
type TtyOutput = NodeJS.WritableStream & { isTTY?: boolean };

/**
 * Line-based prompt reader that keeps multi-line pastes inside the current
 * prompt. With bracketed paste on, the terminal wraps pasted text in markers;
 * those bytes never reach readline. A multi-line paste is shown as a
 * `[Pasted text #N +M lines]` token you can keep typing around, and the token
 * is swapped back for the full text when you press Enter. Prompts entered
 * while the agent is busy are queued, not dropped.
 */
export function createPromptReader(
  input: TtyInput = process.stdin,
  output: TtyOutput = process.stdout,
): PromptReader {
  const bracketed = Boolean(input.isTTY && output.isTTY && input.setRawMode);
  const pastes = new Map<string, string>();
  let pasteCount = 0;

  const placeholderFor = (raw: string): string => {
    const text = raw.replace(/\r\n?/g, '\n');
    const newlines = text.split('\n').length - 1;
    if (newlines === 0) return text;
    const token = `[Pasted text #${++pasteCount} +${newlines} lines]`;
    pastes.set(token, text);
    return token;
  };

  const expand = (line: string): string => {
    let prompt = line;
    for (const [token, text] of pastes) prompt = prompt.split(token).join(text);
    pastes.clear();
    return prompt;
  };

  let lineInput: NodeJS.ReadableStream = input;
  let detach = () => {};
  const disablePaste = () => output.write(PASTE_OFF);

  if (bracketed) {
    // readline reads from this filtered copy of stdin instead of stdin itself.
    const filtered = Object.assign(new PassThrough({ encoding: 'utf8' }), {
      isTTY: true,
      setRawMode: (mode: boolean) => input.setRawMode?.(mode),
    });
    const split = createPasteSplitter(
      (typed) => filtered.write(typed),
      (pasted) => filtered.write(placeholderFor(pasted)),
    );
    const onData = (chunk: Buffer | string) => split.push(String(chunk));

    input.setEncoding('utf8');
    input.on('data', onData);
    // An earlier readline (e.g. the repository path prompt) pauses stdin on
    // close, and a 'data' listener alone doesn't resume an explicitly paused
    // stream. Without this, nothing keeps the process alive and it exits.
    input.resume();
    output.write(PASTE_ON);
    process.once('exit', disablePaste);

    detach = () => {
      split.dispose();
      input.off('data', onData);
      input.pause();
      disablePaste();
      process.off('exit', disablePaste);
    };
    lineInput = filtered;
  }

  const rl = createInterface({ input: lineInput, output });
  const queued: string[] = [];
  let closed = false;
  let waiter: ((prompt: string | null) => void) | undefined;

  rl.on('line', (line) => {
    const prompt = expand(line);
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(prompt);
    } else {
      queued.push(prompt);
    }
  });

  rl.on('close', () => {
    closed = true;
    detach();
    detach = () => {};
    waiter?.(null);
    waiter = undefined;
  });

  return {
    ask(label) {
      const next = queued.shift();
      if (next !== undefined) return Promise.resolve(next);
      if (closed) return Promise.resolve(null);
      rl.setPrompt(label);
      rl.prompt();
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    close() {
      rl.close();
    },
  };
}

/**
 * Splits a raw terminal byte stream into typed input and bracketed pastes.
 * Markers may arrive split across chunks, so a trailing partial marker is held
 * back briefly until the next chunk shows whether it's a marker.
 */
function createPasteSplitter(onTyped: (text: string) => void, onPasted: (text: string) => void) {
  let pending = '';
  let pasting = false;
  let pasted = '';
  let timer: NodeJS.Timeout | undefined;

  const flushPending = () => {
    timer = undefined;
    if (pending && !pasting) onTyped(pending);
    else pasted += pending;
    pending = '';
  };

  const push = (chunk: string) => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    let data = pending + chunk;
    pending = '';

    while (data) {
      const marker = pasting ? PASTE_END : PASTE_START;
      const at = data.indexOf(marker);
      if (at === -1) {
        const keep = partialMarkerSuffix(data, marker);
        const body = data.slice(0, data.length - keep);
        pending = data.slice(data.length - keep);
        if (pasting) pasted += body;
        else if (body) onTyped(body);
        if (pending) timer = setTimeout(flushPending, MARKER_WAIT_MS);
        return;
      }
      const body = data.slice(0, at);
      if (pasting) {
        onPasted(pasted + body);
        pasted = '';
      } else if (body) {
        onTyped(body);
      }
      pasting = !pasting;
      data = data.slice(at + marker.length);
    }
  };

  return {
    push,
    dispose: () => {
      if (timer) clearTimeout(timer);
    },
  };
}

function partialMarkerSuffix(data: string, marker: string): number {
  for (let n = Math.min(marker.length - 1, data.length); n > 0; n--) {
    if (marker.startsWith(data.slice(-n))) return n;
  }
  return 0;
}
