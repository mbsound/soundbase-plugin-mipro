// A pseudo-terminal bridged to a TCP server, standing in for a unit's USB serial port.

import { spawn, spawnSync } from 'node:child_process';

const BRIDGE = `
import os, pty, socket, select, sys, tty
m, s = pty.openpty()
tty.setraw(s)
print(os.ttyname(s), flush=True)
c = socket.create_connection(('127.0.0.1', int(sys.argv[1])))
while True:
    r, _, _ = select.select([m, c], [], [])
    if m in r:
        d = os.read(m, 4096)
        if not d: break
        c.sendall(d)
    if c in r:
        d = c.recv(4096)
        if not d: break
        os.write(m, d)
`;

export const canPty = process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty'], { stdio: 'ignore' }).status === 0;

export async function ptyBridge(port) {
  const child = spawn('python3', ['-c', BRIDGE, String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const path = await new Promise((resolve, reject) => {
    child.stdout.once('data', (d) => resolve(String(d).trim()));
    child.once('error', reject);
  });
  return { path, close: () => child.kill() };
}
