// Prefer the longest match; preserve input order for equal lengths.
function ordered(secrets: string[]) {
  return [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length);
}

function mask(text: string, secrets: string[]) {
  for (const secret of secrets) text = text.replaceAll(secret, '[REDACTED]');
  return text;
}

// Only for a single synchronous snapshot. Live streams read the current list per push.
export function snapshotRedactor(secrets: string[]) {
  const values = ordered(secrets);
  return (text: string) => mask(text, values);
}

/** Retain only suffixes that may become a secret when the next chunk arrives. */
export class Redactor {
  private pending = '';
  constructor(private secrets: () => string[]) {}
  push(chunk: string): string {
    const secrets = ordered(this.secrets());
    const text = mask(this.pending + chunk, secrets);
    let hold = 0;
    for (const secret of secrets) {
      for (let n = Math.min(text.length, secret.length - 1); n > hold; n--) {
        if (text.endsWith(secret.slice(0, n))) {
          hold = n;
          break;
        }
      }
    }
    this.pending = hold ? text.slice(-hold) : '';
    return hold ? text.slice(0, -hold) : text;
  }
  flush() {
    const result = this.pending;
    this.pending = '';
    return result;
  }
}
export function redact(text: string, secrets: string[]): string {
  return mask(text, ordered(secrets));
}
