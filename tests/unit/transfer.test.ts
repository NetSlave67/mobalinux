import { describe, expect, it } from 'vitest';
import { WrongPassword } from '../../src/main/sealed';
import { FORMAT, isEncrypted, readExport, writeExport, type Bundle } from '../../src/main/transfer';

const bundle: Bundle = {
  groups: [{ id: 'g1', name: 'Branch office', vpnId: 'v1' }],
  sessions: [
    {
      id: 's1',
      name: 'core-rtr',
      protocol: 'ssh',
      host: '10.20.30.1',
      username: 'admin',
      groupId: 'g1',
    },
    { id: 's2', name: 'portal', protocol: 'web', url: 'https://portal.example' },
  ],
};

describe('export and import', () => {
  it('writes plain JSON without passwords', async () => {
    const text = await writeExport(bundle);
    expect(isEncrypted(text)).toBe(false);
    expect(await readExport(text)).toEqual(bundle);
  });

  it('refuses to write passwords unencrypted', async () => {
    await expect(writeExport({ ...bundle, passwords: { s1: 'pw' } })).rejects.toThrow(/encrypted/);
  });

  it('encrypts everything, passwords and hostnames, when a password is given', async () => {
    const withPw = { ...bundle, passwords: { s1: 'router-secret' } };
    const text = await writeExport(withPw, 'export-pw-123');
    expect(isEncrypted(text)).toBe(true);
    for (const leak of ['router-secret', '10.20.30.1', 'core-rtr', 'admin'])
      expect(text).not.toContain(leak);
    expect(await readExport(text, 'export-pw-123')).toEqual(withPw);
    await expect(readExport(text, 'wrong-password')).rejects.toBeInstanceOf(WrongPassword);
    await expect(readExport(text)).rejects.toBeInstanceOf(WrongPassword);
  }, 20_000);

  it('rejects a short export password', async () => {
    await expect(writeExport(bundle, 'short')).rejects.toThrow(/at least 8/);
  });

  it('rejects other files', async () => {
    await expect(readExport('not json')).rejects.toThrow(/not a MobaLinux export/);
    await expect(readExport('{"format":"other"}')).rejects.toThrow(/not a MobaLinux export/);
    await expect(readExport(JSON.stringify({ format: FORMAT, version: 2 }))).rejects.toThrow(
      /newer/,
    );
  });

  it('keeps only known fields and sane ids from a crafted file', async () => {
    const text = JSON.stringify({
      format: FORMAT,
      version: 1,
      encrypted: false,
      groups: [{ id: '../../evil', name: 'x' }],
      sessions: [
        {
          id: 's1',
          name: 'a',
          protocol: 'ssh',
          host: 'h',
          hasPassword: true,
          __proto__: { x: 1 },
          extra: 'y',
        },
      ],
    });
    const read = await readExport(text);
    expect(read.groups).toEqual([]);
    expect(read.sessions).toEqual([{ id: 's1', name: 'a', protocol: 'ssh', host: 'h' }]);
  });
});
