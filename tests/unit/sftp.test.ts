import { describe, expect, it } from 'vitest';
import { checkName, kind, sortEntries } from '../../src/main/sftp';
import { formatSize } from '../../src/shared/format';

describe('kind', () => {
  it('reads the file type from mode bits', () => {
    expect(kind(0o040755)).toBe('dir');
    expect(kind(0o100644)).toBe('file');
    expect(kind(0o120777)).toBe('link');
  });
});

describe('checkName', () => {
  it('trims and accepts plain names', () => {
    expect(checkName('  notes.txt ')).toBe('notes.txt');
    expect(checkName('.bashrc')).toBe('.bashrc');
  });
});

describe('sortEntries', () => {
  it('puts folders first and sorts numbers naturally', () => {
    const e = (name: string, type: 'dir' | 'file') => ({ name, type, size: 0, mtime: 0, mode: 0 });
    expect(
      sortEntries([e('b10', 'file'), e('z', 'dir'), e('b9', 'file'), e('a', 'dir')]).map(
        (x) => x.name,
      ),
    ).toEqual(['a', 'z', 'b9', 'b10']);
  });
});

describe('formatSize', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1536, '1.5 KB'],
    [5 * 1024 * 1024, '5.0 MB'],
    [250 * 1024 * 1024, '250 MB'],
    [3 * 1024 ** 4, '3.0 TB'],
  ])('%d bytes -> %s', (bytes, out) => expect(formatSize(bytes)).toBe(out));
});
