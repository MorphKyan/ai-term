import fs from 'node:fs';

export function ensureAskpass(file: string, transport: 'SSH' | 'SFTP') {
  const script = `#!/bin/sh\nprintf '%s\\n' "$BASTION_BRIDGE_${transport}_PASSWORD"\n`;
  let current = '';
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {}
  if (current !== script) fs.writeFileSync(file, script, { mode: 0o700 });
  fs.chmodSync(file, 0o700);
  return file;
}
