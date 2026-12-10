import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Log } from '../../src/main/log';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'moba-log-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Log', () => {
  it('appends timestamped lines and creates folders, private to the user', () => {
    const file = join(dir, 'logs', 'connections.log');
    const log = new Log(file);
    log.write('ssh', 'edge: connected');
    log.write('ssh', 'edge: closed: Connection reset');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z \[ssh\] edge: connected$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('rotates once the file is too big', () => {
    const file = join(dir, 'c.log');
    const log = new Log(file, 200);
    for (let i = 0; i < 20; i++) log.write('ssh', `line ${i} ${'x'.repeat(20)}`);
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(statSync(file).size).toBeLessThan(300);
  });

  it('never throws, even when it cannot write', () => {
    const blocker = join(dir, 'not-a-folder');
    writeFileSync(blocker, '');
    expect(() => new Log(join(blocker, 'c.log')).write('ssh', 'x')).not.toThrow();
  });
});
