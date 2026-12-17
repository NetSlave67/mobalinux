// Session passwords live in the desktop keyring (GNOME Keyring, KWallet, KeePassXC...)
// through the freedesktop Secret Service, never in config.json. secret-tool ships with
// libsecret, which every desktop that has a keyring already installs.
import { execFile } from 'node:child_process';
import { missingError } from './packages';

const MISSING =
  'Saving passwords needs secret-tool and a running keyring. Install it, or leave the ' +
  'password empty and you will be asked for it when connecting.';

export class Secrets {
  constructor(private readonly bin = 'secret-tool') {}

  private run(args: string[], input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(this.bin, args, { timeout: 60_000 }, (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return reject(missingError('keyring', MISSING));
        reject(new Error(`Keyring: ${stderr.trim() || err.message}`));
      });
      child.stdin?.end(input ?? '');
    });
  }

  private attrs(sessionId: string): string[] {
    return ['application', 'mobalinux', 'session', sessionId];
  }

  async set(sessionId: string, label: string, password: string): Promise<void> {
    await this.run(['store', `--label=MobaLinux: ${label}`, ...this.attrs(sessionId)], password);
  }

  /** Undefined when nothing is stored for the session. */
  async get(sessionId: string): Promise<string | undefined> {
    try {
      const out = await this.run(['lookup', ...this.attrs(sessionId)]);
      return out === '' ? undefined : out.replace(/\n$/, '');
    } catch (err) {
      // lookup exits 1 with no output when the item doesn't exist
      if (/^Keyring: (Command failed|$)/.test((err as Error).message)) return undefined;
      throw err;
    }
  }

  async delete(sessionId: string): Promise<void> {
    await this.run(['clear', ...this.attrs(sessionId)]).catch(() => undefined);
  }
}
