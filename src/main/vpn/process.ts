import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import net from 'node:net';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

export function which(cmd: string, extraDirs: string[] = []): string | undefined {
  const dirs = [...extraDirs, ...(process.env.PATH ?? '').split(delimiter)];
  for (const dir of dirs) {
    const full = join(dir, cmd);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => resolve(false));
  });
}

export interface Managed {
  child: ChildProcess;
  /**
   * Resolves once `ready` matches stdout/stderr (RegExp) or the port accepts
   * connections (number). Rejects if the process exits first.
   */
  ready: Promise<void>;
  stop(): Promise<void>;
}

export function runUntilReady(
  cmd: string,
  args: string[],
  ready: RegExp | number,
  opts: SpawnOptions & { timeoutMs?: number } = {},
): Managed {
  const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

  const readyPromise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${cmd} did not come up in time\n${log.slice(-800)}`));
    }, opts.timeoutMs ?? 30_000);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const onOutput = (chunk: Buffer): void => {
      log += chunk.toString();
      if (ready instanceof RegExp && ready.test(log)) done();
    };
    if (typeof ready === 'number') {
      const poll = async (): Promise<void> => {
        while (child.exitCode === null && child.signalCode === null) {
          if (await canConnect(ready)) return done();
          await new Promise((r) => setTimeout(r, 150));
        }
      };
      void poll();
    }
    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${cmd} exited with code ${code}\n${log.slice(-800)}`));
    });
  });

  return {
    child,
    ready: readyPromise,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const t = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(t);
    },
  };
}
