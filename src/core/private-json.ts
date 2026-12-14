import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

export function writePrivateJson(file: string, value: unknown, suffix: string = randomUUID()) {
  const tmp = `${file}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}
