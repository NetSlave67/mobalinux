// Small append-only log in the data folder, so dropped connections can be diagnosed
// after the fact. Never pass secrets here.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_LOG_BYTES = 1024 * 1024;

export class Log {
  constructor(
    private readonly file: string,
    private readonly maxBytes = MAX_LOG_BYTES,
  ) {}

  write(scope: string, message: string): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      if (statSafe(this.file) > this.maxBytes) renameSync(this.file, `${this.file}.1`);
      appendFileSync(this.file, `${new Date().toISOString()} [${scope}] ${message}\n`, {
        mode: 0o600,
      });
    } catch {
      // logging must never break the app
    }
  }
}

function statSafe(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}
