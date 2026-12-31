import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:net';

export function freePort(): Promise<number> {
  return new Promise((found, failed) => {
    const probe = createServer();
    probe.once('error', failed);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object' ? found(address.port) : failed(new Error('no port'))));
    });
  });
}

function leftRunning(folder: string, port: number): number[] {
  const inside = realpathSync(folder);
  const byFolder = spawnSync('lsof', ['-nP', '-a', '-d', 'cwd', '-Fpn'], { encoding: 'utf8' }).stdout;
  const pids = new Set<number>();
  let pid = 0;
  for (const line of byFolder.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (line.startsWith(`n${inside}/`) && pid !== process.pid) pids.add(pid);
  }
  const listening = spawnSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout;
  for (const line of listening.split('\n').filter(Boolean)) pids.add(Number(line));
  return [...pids];
}

export function stopLeftRunning(folder: string, port: number): void {
  for (const pid of leftRunning(folder, port)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      continue;
    }
  }
}
