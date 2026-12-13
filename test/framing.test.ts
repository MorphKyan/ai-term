import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CommandFrame,
  makeCommand,
  decodeTmuxBytes,
  cleanOutput,
  shellQuote,
  OutputCleaner,
} from '../src/core/framing.js';
import { Redactor, snapshotRedactor } from '../src/core/redactor.js';

for (const mode of ['session', 'subshell'] as const) {
  test(`frames exclude history and echoed source in ${mode} mode, including every split position`, () => {
    const f = makeCommand("printf 'hello\\n'", '/tmp/a b', mode);
    assert.ok(!f.line.includes(f.begin));
    assert.ok(!f.line.includes(f.end));
    const input = `old output\r\n$ ${f.line}\r\n\r\n${f.begin}\r\nhello\r\n\r\n${f.end}:7\r\n$ `;
    for (let split = 0; split < input.length; split++) {
      let output = '';
      let exit: number | undefined;
      const frame = new CommandFrame(
        f.begin,
        f.end,
        (s) => (output += s),
        (c) => (exit = c),
      );
      frame.push(input.slice(0, split));
      frame.push(input.slice(split));
      assert.equal(output, 'hello\r\n');
      assert.equal(exit, 7);
    }
  });
}
test('control mode octal decoding preserves Unicode and control bytes', () => {
  assert.equal(
    decodeTmuxBytes(Buffer.from('中文\\015\\012\\033[31m\\134')).toString(),
    '中文\r\n\x1b[31m\\',
  );
  assert.equal(cleanOutput('\x1b[31m中文\x1b[0m\r\n'), '中文\n');
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
});
test('streaming redaction catches secrets across arbitrary chunks', () => {
  for (let split = 0; split <= 24; split++) {
    const redact = new Redactor(() => ['private-test-secret']);
    const text = 'a private-test-secret b';
    assert.equal(
      redact.push(text.slice(0, split)) + redact.push(text.slice(split)) + redact.flush(),
      'a [REDACTED] b',
    );
  }
});
test('output cleaning retains ANSI state across chunks', () => {
  const input = 'a\x1b[31m红色\x1b[0m\x1b]0;hidden title\x07b\r\n';
  for (let split = 0; split < input.length; split++) {
    const cleaner = new OutputCleaner();
    assert.equal(
      cleaner.push(input.slice(0, split)) + cleaner.push(input.slice(split)),
      'a红色b\n',
    );
  }
});

test('frame buffering preserves UTF-8 output when the retained tail splits a surrogate pair', () => {
  const { begin, end } = makeCommand('true');
  const payload = '中文🌍𠮷'.repeat(24);
  for (let split = 0; split <= payload.length; split++) {
    const chunks: Buffer[] = [];
    const exits: number[] = [];
    const frame = new CommandFrame(
      begin,
      end,
      (text) => chunks.push(Buffer.from(text)),
      (code) => exits.push(code),
    );
    frame.push(begin + '\n' + payload.slice(0, split));
    frame.push(payload.slice(split) + '\n' + end + ':0\n');
    assert.equal(Buffer.concat(chunks).toString(), payload, `split ${split}`);
    assert.deepEqual(exits, [0]);
  }
});

test('screen and streaming cleaners keep only tab and LF from plain ASCII controls', () => {
  const controls = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i))
    .filter((char) => char !== '\x1b')
    .join('');
  const input = controls + '\x7f中文🌍\r\r\n';
  assert.equal(cleanOutput(input), '\t\n中文🌍\n');
  assert.equal(new OutputCleaner().push(input), cleanOutput(input));
});

test('streamed titles and charset selectors can span single-character chunks', () => {
  const cleaner = new OutputCleaner();
  const input = '\x1b(BA\x1b]title\x1b\\B\x1bPtext\x07C\x1b[0m';
  assert.equal(Array.from(input, (char) => cleaner.push(char)).join(''), 'ABC');
});

test('tmux decoding leaves partial and non-octal escapes intact', () => {
  const data = Buffer.from('\\078\\x00\\00\\134\\');
  assert.equal(decodeTmuxBytes(data).toString(), '\\078\\x00\\00\\\\');
});

test('snapshot redaction orders overlaps once; streaming still refreshes secrets on every push', () => {
  const secrets = ['fixture', '', 'fixture-long', 'fixture'];
  const snapshot = snapshotRedactor(secrets);
  assert.equal(snapshot('fixture-long fixture'), '[REDACTED] [REDACTED]');
  const stream = new Redactor(() => secrets);
  assert.equal(stream.push('fixture-long fi'), '[REDACTED] ');
  secrets.splice(0, secrets.length, 'final', 'final');
  assert.equal(stream.push('nal fixture') + stream.flush(), '[REDACTED] fixture');
  assert.equal(snapshot('fixture-long final'), '[REDACTED] final');
});

test('plain chunks preserve Unicode and only resume after an unfinished escape ends', () => {
  const cleaner = new OutputCleaner();
  assert.equal(cleaner.push('正文\x1b]title'), '正文');
  assert.equal(cleaner.push('hidden'.repeat(1000)), '');
  assert.equal(cleaner.push('remaining\x07visible'), 'visible');
  assert.equal(cleaner.push('中\u009b42m😀\r\n\t\x7f'), '中\u009b42m😀\n\t');
});
