import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Secrets } from '../../src/main/secrets';

// Fake secret-tool backed by files, so tests never touch the real keyring.
const FAKE = (dir: string) => `#!/bin/sh
cmd=$1; shift
[ "$cmd" = store ] && shift
key=$(echo "$@" | tr ' /' '__')
case "$cmd" in
  store) cat > "${dir}/$key" ;;
  lookup) [ -f "${dir}/$key" ] || exit 1; cat "${dir}/$key" ;;
  clear) rm -f "${dir}/$key" ;;
esac
echo "$cmd $*" >> "${dir}/calls"
`;

let dir: string;
let secrets: Secrets;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'moba-secrets-'));
  writeFileSync(join(dir, 'secret-tool'), FAKE(dir));
  chmodSync(join(dir, 'secret-tool'), 0o755);
  secrets = new Secrets(join(dir, 'secret-tool'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Secrets', () => {
  it('stores, reads back and clears a password', async () => {
    await secrets.set('s1', 'edge-router-1', 'p@ss word!');
    expect(await secrets.get('s1')).toBe('p@ss word!');
    await secrets.delete('s1');
    expect(await secrets.get('s1')).toBeUndefined();
  });

  it('scopes items to the app and the session', async () => {
    await secrets.set('s1', 'a', 'one');
    await secrets.set('s2', 'b', 'two');
    expect(await secrets.get('s1')).toBe('one');
    expect(await secrets.get('s2')).toBe('two');
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain(
      'store application mobalinux session s1',
    );
  });

  it('passes the password on stdin, never as an argument', async () => {
    await secrets.set('s1', 'label', 'top-secret');
    expect(readFileSync(join(dir, 'calls'), 'utf8')).not.toContain('top-secret');
  });

  it('returns undefined for unknown sessions', async () => {
    expect(await secrets.get('nope')).toBeUndefined();
  });

  it('explains how to fix a missing secret-tool', async () => {
    const missing = new Secrets(join(dir, 'does-not-exist'));
    await expect(missing.set('s1', 'x', 'y')).rejects.toThrow(/secret-tool.*\[install:keyring\]/s);
  });

  it('surfaces keyring errors', async () => {
    writeFileSync(
      join(dir, 'secret-tool'),
      '#!/bin/sh\necho "Cannot autolaunch D-Bus" >&2\nexit 1\n',
    );
    await expect(secrets.set('s1', 'x', 'y')).rejects.toThrow('Keyring: Cannot autolaunch D-Bus');
  });
});
