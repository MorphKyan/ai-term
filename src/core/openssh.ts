export function openSshOptions(knownHosts: string, connectTimeout: number, aliveInterval: number) {
  return [
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    'GlobalKnownHostsFile=/dev/null',
    `UserKnownHostsFile=${knownHosts}`,
    `ConnectTimeout=${connectTimeout}`,
    `ServerAliveInterval=${aliveInterval}`,
    'ServerAliveCountMax=3',
    'PubkeyAuthentication=no',
    'PreferredAuthentications=password',
    'NumberOfPasswordPrompts=1',
    'LogLevel=ERROR',
  ].flatMap((option) => ['-o', option]);
}
