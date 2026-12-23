import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';

export function run(cmd: string, args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

export async function must(cmd: string, args: string[], cwd: string): Promise<string> {
  const { code, out } = await run(cmd, args, cwd);
  if (code !== 0)
    throw new Error(
      `${path.basename(cmd)} ${args[0]} exited ${code}:\n${out.trimEnd().split('\n').slice(-20).join('\n')}`,
    );
  return out.trim();
}

export const tokenCommand = (command: string) => must('/bin/sh', ['-c', command], process.cwd());

export const routineTokenCommand = (command: string, timeout: number) =>
  execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', timeout }).trim();
