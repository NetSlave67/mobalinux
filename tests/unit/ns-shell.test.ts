import { mkdtempSync, rmSync, statSync } from 'node:fs';
import type { Server } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Pty from 'node-pty';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NsShell, serveShells } from '../../src/main/vpn/ns-shell';

const pty = createRequire(import.meta.url)('node-pty') as typeof Pty;

describe('terminals inside a VPN (shell socket)', () => {
  let dir: string;
  let server: Server;
  let socket: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'moba-nsshell-'));
    socket = join(dir, 'shell.sock');
    server = await serveShells(socket, pty);
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  const open = (events: { data?: (d: string) => void; close?: (r: string) => void }): NsShell =>
    NsShell.open(
      socket,
      { cols: 80, rows: 24, shell: '/bin/sh', cwd: dir, env: { PATH: process.env.PATH! } },
      'office',
      { data: events.data ?? (() => undefined), close: events.close ?? (() => undefined) },
    );

  it('is a socket only its owner can use', () => {
    expect(statSync(socket).mode & 0o777).toBe(0o600);
  });

  it('runs what is typed straight away, and reports how the shell ended', async () => {
    let out = '';
    const reason = await new Promise<string>((resolve) => {
      const shell = open({ data: (d) => (out += d), close: resolve });
      // Typed before the socket is even connected: must not be lost.
      shell.write('echo "hello $((6 * 7))"; exit 3\n');
    });
    expect(out).toContain('hello 42');
    expect(reason).toBe('sh exited (code 3)');
  });

  it('resizes the terminal', async () => {
    let out = '';
    await new Promise<string>((resolve) => {
      const shell = open({ data: (d) => (out += d), close: resolve });
      shell.resize(132, 40);
      shell.write('stty size; exit\n');
    });
    expect(out).toContain('40 132');
  });

  it('says so when the VPN is gone', async () => {
    rmSync(socket);
    const reason = await new Promise<string>((resolve) => open({ close: resolve }));
    expect(reason).toMatch(/Could not open a terminal in office/);
  });
});
