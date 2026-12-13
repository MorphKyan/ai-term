import { randomBytes } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { ExecutionMode } from '../shared.js';

export function shellQuote(s: string): string {
  return "'" + s.replaceAll("'", "'\\''") + "'";
}
function stripControls(s: string) {
  // Preserve only tabs and line feeds among ASCII controls, including for CRLF.
  return s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}
export function cleanOutput(s: string): string {
  return stripControls(stripVTControlCharacters(s));
}
export class OutputCleaner {
  private state: 'text' | 'esc' | 'csi' | 'string' | 'stringEsc' | 'charset' = 'text';
  push(text: string) {
    // A chunk without ESC may still be part of an earlier control sequence.
    if (text.length >= 16 && this.state === 'text' && !text.includes('\x1b'))
      return stripControls(text);
    let output = '';
    for (const char of text) {
      if (this.state === 'text') {
        if (char === '\x1b') this.state = 'esc';
        else if (char === '\n' || char === '\t' || (char.charCodeAt(0) >= 32 && char !== '\x7f'))
          output += char;
      } else if (this.state === 'esc') {
        if (char === '[') this.state = 'csi';
        else if (']P^_'.includes(char)) this.state = 'string';
        else if ('()*+-./'.includes(char)) this.state = 'charset';
        else this.state = 'text';
      } else if (this.state === 'csi') {
        if (char >= '@' && char <= '~') this.state = 'text';
      } else if (this.state === 'string') {
        if (char === '\x07') this.state = 'text';
        else if (char === '\x1b') this.state = 'stringEsc';
      } else if (this.state === 'stringEsc') this.state = char === '\\' ? 'text' : 'string';
      else this.state = 'text';
    }
    return output;
  }
}
// Bash reconstructs control bytes inside the quoted argument. Readline sees
// one physical line even if the remote shell disables bracketed paste.
function bashArgument(text: string) {
  if (!/[\x00-\x1f\x7f]/.test(text)) return shellQuote(text);
  return (
    "$'" +
    text.replace(/[\\'\x00-\x1f\x7f]/g, (char) => {
      if (char === '\n') return '\\n';
      if (char === '\t') return '\\t';
      if (char === '\r') return '\\r';
      if (char === "'" || char === '\\') return '\\' + char;
      return '\\x' + char.charCodeAt(0).toString(16).padStart(2, '0');
    }) +
    "'"
  );
}
export function makeCommand(command: string, cwd?: string, mode: ExecutionMode = 'session') {
  const nonce = randomBytes(16).toString('hex');
  const begin = `__BASTION_BRIDGE_BEGIN_${nonce}__`;
  const end = `__BASTION_BRIDGE_END_${nonce}__`;
  const execution =
    mode === 'session'
      ? `${cwd ? `builtin cd -- ${bashArgument(cwd)} && ` : ''}builtin eval -- ${bashArgument(command)}`
      : `command bash -c ${bashArgument(cwd ? `cd -- ${shellQuote(cwd)} || exit $?\n${command}` : command)}`;
  // Split the sentinel in the source so terminal echo cannot match the real sentinel.
  const line = `builtin printf '\\n%s%s\\n' '__BASTION_BRIDGE_BEGIN_' '${nonce}__'; ${execution}; builtin printf '\\n%s%s:%s\\n' '__BASTION_BRIDGE_END_' '${nonce}__' "$?"`;
  return { begin, end, line };
}
export class CommandFrame {
  private pending = '';
  private readonly beginPattern: RegExp;
  private readonly endPattern: RegExp;
  private started = false;
  private ended = false;
  constructor(
    private readonly begin: string,
    private readonly end: string,
    private output: (s: string) => void,
    private complete: (code: number) => void,
  ) {
    this.beginPattern = new RegExp(`(?:^|\\r?\\n)${begin}\\r?\\n`);
    this.endPattern = new RegExp(`\\r?\\n${end}:(\\d{1,3})\\r?\\n`);
  }
  push(data: string) {
    if (this.ended) return;
    this.pending += data;
    if (!this.started) {
      const match = this.beginPattern.exec(this.pending);
      if (!match) {
        this.pending = this.pending.slice(-(this.begin.length + 6));
        return;
      }
      this.pending = this.pending.slice(match.index + match[0].length);
      this.started = true;
    }
    const finish = this.endPattern.exec(this.pending);
    if (finish) {
      this.output(this.pending.slice(0, finish.index));
      this.pending = '';
      this.ended = true;
      this.complete(Number(finish[1]));
      return;
    }
    let keep = this.end.length + 16;
    if (this.pending.length > keep) {
      // Each emitted chunk is encoded independently. Keep surrogate pairs together.
      if (this.pending.codePointAt(this.pending.length - keep - 1)! > 0xffff) keep++;
      this.output(this.pending.slice(0, -keep));
      this.pending = this.pending.slice(-keep);
    }
  }
  flush() {
    if (this.started && !this.ended) this.output(this.pending);
    this.pending = '';
  }
}

function octalDigit(byte: number) {
  return byte >= 48 && byte <= 55;
}

export function decodeTmuxBytes(data: Buffer): Buffer {
  const bytes = Buffer.allocUnsafe(data.length);
  let length = 0;
  for (let i = 0; i < data.length; i++) {
    if (
      data[i] === 92 &&
      i + 3 < data.length &&
      octalDigit(data[i + 1]) &&
      octalDigit(data[i + 2]) &&
      octalDigit(data[i + 3])
    ) {
      bytes[length++] = ((data[i + 1] - 48) << 6) | ((data[i + 2] - 48) << 3) | (data[i + 3] - 48);
      i += 3;
    } else bytes[length++] = data[i];
  }
  return bytes.subarray(0, length);
}
