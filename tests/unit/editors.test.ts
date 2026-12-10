import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCommand, detectEditors, launchEditor } from '../../src/main/editors';

describe('buildCommand', () => {
  it('appends the file when there is no placeholder', () => {
    expect(buildCommand('code', '/tmp/a b.txt')).toEqual(['code', '/tmp/a b.txt']);
    expect(buildCommand('xdg-terminal-exec nvim', '/f')).toEqual([
      'xdg-terminal-exec',
      'nvim',
      '/f',
    ]);
  });

  it('puts the file where {file} is', () => {
    expect(buildCommand('code --wait {file} --new-window', '/f')).toEqual([
      'code',
      '--wait',
      '/f',
      '--new-window',
    ]);
    expect(buildCommand('emacsclient -c --eval "(find-file \\"{file}\\")"', '/f')).toEqual([
      'emacsclient',
      '-c',
      '--eval',
      '(find-file "/f")',
    ]);
  });

  it('handles quotes, escapes and extra spaces like a shell', () => {
    expect(buildCommand(`  "/opt/My Editor/bin/ed"   -a 'x y'  b\\ c `, '/f')).toEqual([
      '/opt/My Editor/bin/ed',
      '-a',
      'x y',
      'b c',
      '/f',
    ]);
    expect(buildCommand(`ed ''`, '/f')).toEqual(['ed', '', '/f']);
  });

  it('never runs a shell, so the file name cannot inject commands', () => {
    expect(buildCommand('code', '/tmp/$(rm -rf ~);x')).toEqual(['code', '/tmp/$(rm -rf ~);x']);
  });

  it('rejects broken commands', () => {
    expect(() => buildCommand('code "unterminated', '/f')).toThrow(/quote/);
    expect(() => buildCommand('   ', '/f')).toThrow(/empty/);
  });
});

describe('detectEditors', () => {
  it('offers the default, Omarchy, GUI editors, and terminal editors in a terminal', () => {
    const installed = new Set([
      'omarchy-launch-editor',
      'code',
      'nvim',
      'nano',
      'xdg-terminal-exec',
      'foot',
    ]);
    const list = detectEditors((c) => installed.has(c));
    expect(list.map((e) => e.label)).toEqual([
      'System default app',
      'Omarchy default editor',
      'VS Code',
      'Neovim (in xdg-terminal-exec)',
      'nano (in xdg-terminal-exec)',
    ]);
    expect(list[3].command).toBe('xdg-terminal-exec nvim');
  });

  it('uses each terminal’s own syntax', () => {
    const list = detectEditors((c) => c === 'alacritty' || c === 'vim');
    expect(list.at(-1)!.command).toBe('alacritty -e vim');
  });

  it('skips terminal editors when there is no terminal', () => {
    expect(detectEditors((c) => c === 'nvim')).toHaveLength(1);
  });
});

describe('launchEditor', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'moba-editor-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const script = (name: string, body: string): string => {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };

  it('starts the editor with the file', async () => {
    const ed = script('ed', `echo "$@" > "${dir}/args"; sleep 2`);
    await launchEditor(`${ed} --flag`, '/remote copy.txt', 200);
    expect(readFileSync(join(dir, 'args'), 'utf8').trim()).toBe('--flag /remote copy.txt');
  });

  it('accepts editors that hand off and exit straight away', async () => {
    await expect(launchEditor(script('ok', 'exit 0'), '/f', 200)).resolves.toBeUndefined();
  });

  it('reports a missing program', async () => {
    await expect(launchEditor('definitely-not-an-editor-xyz', '/f')).rejects.toThrow(
      '"definitely-not-an-editor-xyz" was not found',
    );
  });

  it('reports an editor that fails at once', async () => {
    const bad = script('bad', 'echo "cannot open display" >&2; exit 2');
    await expect(launchEditor(bad, '/f', 1000)).rejects.toThrow(
      /exited with code 2: cannot open display/,
    );
  });
});
