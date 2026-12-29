import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Credentials, type PasswordStore } from '../../src/main/credentials';
import { open, seal, WrongPassword } from '../../src/main/sealed';
import { Vault } from '../../src/main/vault';

// Cheap scrypt settings: these tests check behaviour, not key stretching.
const FAST = { N: 2 ** 10, r: 8, p: 1 };
let dir: string;
let file: string;
let answers: (string | undefined)[];
let asked: boolean[];

const vault = (): Vault =>
  new Vault(file, async (retry) => (asked.push(retry), answers.shift()), FAST);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'moba-vault-'));
  file = join(dir, 'vault.json');
  answers = [];
  asked = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('sealed', () => {
  it('round-trips and detects a wrong password', async () => {
    const s = await seal('correct horse', 'secret text', { name: 'scrypt', ...FAST, salt: 'AAAA' });
    expect(await open('correct horse', s)).toBe('secret text');
    await expect(open('wrong horse!', s)).rejects.toBeInstanceOf(WrongPassword);
  });

  it('detects tampering', async () => {
    const s = await seal('correct horse', 'pay 10', { name: 'scrypt', ...FAST, salt: 'AAAA' });
    const data = Buffer.from(s.data, 'base64');
    data[0] ^= 1;
    await expect(
      open('correct horse', { ...s, data: data.toString('base64') }),
    ).rejects.toBeInstanceOf(WrongPassword);
  });

  it('refuses scrypt settings that would hang or exhaust memory', async () => {
    const s = await seal('correct horse', 'x', { name: 'scrypt', ...FAST, salt: 'AAAA' });
    await expect(open('correct horse', { ...s, kdf: { ...s.kdf, N: 2 ** 30 } })).rejects.toThrow(
      /Unsupported/,
    );
  });
});

describe('Vault', () => {
  it('keeps passwords encrypted, in a private file', async () => {
    await vault().create('master-pw-1', { s1: 'router-secret' });
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('router-secret');
    // Ids are secret too (as a JSON key; random base64 may contain the letters).
    expect(text).not.toContain('"s1"');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('asks for the master password once when locked, retrying after a wrong one', async () => {
    await vault().create('master-pw-1', { s1: 'a', s2: 'b' });
    const v = vault();
    answers = ['nope-nope', 'master-pw-1'];
    const [a, b] = await Promise.all([v.get('s1'), v.get('s2')]);
    expect([a, b]).toEqual(['a', 'b']);
    expect(asked).toEqual([false, true]);
    await v.get('s1');
    expect(asked).toHaveLength(2); // stays unlocked
  });

  it('stays locked when the person cancels', async () => {
    await vault().create('master-pw-1', { s1: 'a' });
    answers = [undefined];
    await expect(vault().get('s1')).rejects.toThrow(/locked/);
  });

  it('locks on request', async () => {
    const v = vault();
    await v.create('master-pw-1', { s1: 'a' });
    v.lock();
    answers = ['master-pw-1'];
    expect(await v.get('s1')).toBe('a');
    expect(asked).toEqual([false]);
  });

  it('saves changes and changes the master password', async () => {
    const v = vault();
    await v.create('master-pw-1', {});
    await v.set('s1', 'one');
    await v.set('s2', 'two');
    await v.delete('s2');
    await expect(v.changeMaster('wrong-one', 'master-pw-2')).rejects.toBeInstanceOf(WrongPassword);
    await v.changeMaster('master-pw-1', 'master-pw-2');
    await expect(vault().verify('master-pw-1')).rejects.toThrow(/Wrong master password/);
    const again = vault();
    await again.unlock('master-pw-2');
    expect(await again.all()).toEqual({ s1: 'one' });
  });

  it('rejects a short master password', async () => {
    await expect(vault().create('short', {})).rejects.toThrow(/at least 8/);
    expect(existsSync(file)).toBe(false);
  });
});

describe('Credentials', () => {
  let keyring: Map<string, string>;
  let creds: Credentials;
  beforeEach(() => {
    keyring = new Map([
      ['s1', 'one'],
      ['s2', 'two'],
    ]);
    const store: PasswordStore = {
      get: async (id) => keyring.get(id),
      set: async (id, _label, pw) => void keyring.set(id, pw),
      delete: async (id) => void keyring.delete(id),
    };
    creds = new Credentials(store, vault());
  });

  it('uses the keyring until a master password is set, then moves everything to the vault', async () => {
    expect(creds.protectedByMaster()).toBe(false);
    await creds.set('s3', 'three', 'three');
    expect(keyring.get('s3')).toBe('three');

    await creds.enableMaster('master-pw-1', ['s1', 's2', 's3']);
    expect(keyring.size).toBe(0);
    expect(creds.protectedByMaster()).toBe(true);
    expect(await creds.get('s2')).toBe('two');
    await creds.set('s4', 'four', 'four');
    expect(keyring.has('s4')).toBe(false);
    expect(await creds.reveal('master-pw-1')).toEqual({
      s1: 'one',
      s2: 'two',
      s3: 'three',
      s4: 'four',
    });
    await expect(creds.reveal('wrong-pass')).rejects.toBeInstanceOf(WrongPassword);
  });

  it('moves passwords back to the keyring when the master password is removed', async () => {
    await creds.enableMaster('master-pw-1', ['s1', 's2']);
    await expect(creds.disableMaster('wrong-pass', String)).rejects.toBeInstanceOf(WrongPassword);
    expect(existsSync(file)).toBe(true);
    await creds.disableMaster('master-pw-1', String);
    expect(existsSync(file)).toBe(false);
    expect(Object.fromEntries(keyring)).toEqual({ s1: 'one', s2: 'two' });
  });

  it('keeps the vault when the keyring fails while removing the master password', async () => {
    await creds.enableMaster('master-pw-1', ['s1']);
    const broken = new Credentials(
      {
        get: async () => undefined,
        set: async () => Promise.reject(new Error('no keyring')),
        delete: async () => undefined,
      },
      vault(),
    );
    await expect(broken.disableMaster('master-pw-1', String)).rejects.toThrow(/no keyring/);
    expect(existsSync(file)).toBe(true);
  });
});

it('a corrupted vault file says so instead of claiming a wrong password', async () => {
  writeFileSync(file, '{"v":1}');
  await expect(vault().unlock('master-pw-1')).rejects.toThrow(/damaged/);
});
