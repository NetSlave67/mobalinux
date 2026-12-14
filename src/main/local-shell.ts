// A terminal on this computer: the user's login shell in a pseudo-terminal (node-pty).
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { createRequire } from 'node:module';
import type * as Pty from 'node-pty';

export interface LocalShellEvents {
  data(text: string): void;
  close(reason: string): void;
}

/** The environment the shell starts with: ours, minus what only made sense for this app. */
export function shellEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || /^(ELECTRON_|MOBALINUX_|CHROME_|GOOGLE_)/.test(k)) continue;
    out[k] = v;
  }
  // An AppImage puts its own libraries first; programs started from the shell must not see them.
  if (env.APPIMAGE && env.APPDIR && out.LD_LIBRARY_PATH) {
    const kept = out.LD_LIBRARY_PATH.split(':').filter((p) => p && !p.startsWith(env.APPDIR!));
    if (kept.length) out.LD_LIBRARY_PATH = kept.join(':');
    else delete out.LD_LIBRARY_PATH;
  }
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  return out;
}

export function userShell(env: NodeJS.ProcessEnv = process.env): string {
  return env.SHELL && env.SHELL.startsWith('/') ? env.SHELL : '/bin/bash';
}

let ptyModule: typeof Pty | undefined;

/** Loaded on first use: if the native module can't load here, only local tabs are affected. */
function pty(): typeof Pty {
  if (!ptyModule) {
    try {
      ptyModule = createRequire(__filename)('node-pty') as typeof Pty;
    } catch (err) {
      throw new Error(
        `Local terminals are not available on this system (${(err as Error).message})`,
        { cause: err },
      );
    }
  }
  return ptyModule;
}

export class LocalShell {
  private closed = false;

  private constructor(private readonly proc: Pty.IPty) {}

  static open(size: { cols: number; rows: number }, events: LocalShellEvents): LocalShell {
    const shell = userShell();
    const proc = pty().spawn(shell, [], {
      name: 'xterm-256color',
      cols: size.cols,
      rows: size.rows,
      cwd: homedir(),
      env: shellEnv(process.env),
    });
    const conn = new LocalShell(proc);
    proc.onData((d) => events.data(d));
    proc.onExit(({ exitCode, signal }) => {
      if (conn.closed) return;
      conn.closed = true;
      events.close(
        signal
          ? `${basename(shell)} was stopped (signal ${signal})`
          : `${basename(shell)} exited (code ${exitCode})`,
      );
    });
    return conn;
  }

  write(data: string): void {
    if (!this.closed) this.proc.write(data);
  }

  resize(cols: number, rows: number): void {
    if (!this.closed && cols > 0 && rows > 0) this.proc.resize(cols, rows);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.proc.kill('SIGHUP');
  }
}
