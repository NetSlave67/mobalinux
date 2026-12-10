// RDP is handed to FreeRDP 3. Arguments go over stdin (/args-from:stdin) so the
// password never shows up in the process list.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import type { Session } from '../shared/types';
import { which } from './vpn/process';

const CANDIDATES = ['sdl-freerdp3', 'xfreerdp3', 'sdl-freerdp', 'xfreerdp'];

export function isFreerdp3(bin: string): boolean {
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    return /version 3\./i.test(out);
  } catch {
    return false;
  }
}

export function findFreerdp(
  lookup: (cmd: string) => string | undefined = (c) => which(c),
  check: (bin: string) => boolean = isFreerdp3,
): string | undefined {
  for (const name of CANDIDATES) {
    const bin = lookup(name);
    if (bin && check(bin)) return bin;
  }
  return undefined;
}

export function rdpArgs(
  session: Session,
  opts: { password?: string; proxyPort?: number },
): string[] {
  const fields = [session.username, opts.password].filter(Boolean) as string[];
  if (fields.some((f) => /[\r\n]/.test(f))) throw new Error('Credentials cannot contain newlines');
  const args = [
    `/v:${session.host}:${session.port ?? 3389}`,
    `/title:${session.name}`,
    '/cert:tofu',
    '/dynamic-resolution',
    '+clipboard',
  ];
  if (session.username) args.push(`/u:${session.username}`);
  if (opts.password) args.push(`/p:${opts.password}`);
  if (opts.proxyPort) args.push(`/proxy:socks5://127.0.0.1:${opts.proxyPort}`);
  return args;
}

export function launchRdp(bin: string, args: string[]): ChildProcess {
  const child = spawn(bin, ['/args-from:stdin'], { stdio: ['pipe', 'ignore', 'pipe'] });
  child.stdin?.end(`${args.join('\n')}\n`);
  return child;
}
