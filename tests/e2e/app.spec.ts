import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import type { MobaApi } from '../../src/shared/api';
import { startSshServer, type TestSshServer } from '../helpers/ssh-server';
import { startTelnetDevice } from '../helpers/telnet-server';

let dataDir: string;
let app: ElectronApplication;
let page: Page;

/** File-backed stand-in for secret-tool so tests never touch the real keyring. */
function fakeSecretTool(): string {
  const bin = join(dataDir, 'secret-tool');
  writeFileSync(
    bin,
    `#!/bin/sh\ncmd=$1; shift; [ "$cmd" = store ] && shift\nf="${dataDir}/secret-$(echo "$@" | tr ' ' _)"\n` +
      `case $cmd in store) cat > "$f";; lookup) cat "$f" 2>/dev/null || exit 1;; clear) rm -f "$f";; esac\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * firstRun: start like a new install; otherwise the master password question is skipped.
 * secretTool: a different secret-tool (e.g. a missing one).
 */
async function launch({ firstRun = false, secretTool = '' } = {}): Promise<void> {
  const config = join(dataDir, 'config.json');
  if (!firstRun && !existsSync(config)) writeFileSync(config, '{"askedMaster":true}');
  app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      MOBALINUX_DATA_DIR: dataDir,
      MOBALINUX_SECRET_TOOL: secretTool || fakeSecretTool(),
      MOBALINUX_HIDDEN: process.env.CI ? '' : '1',
      SSH_AUTH_SOCK: '',
      PATH: '/usr/bin:/bin',
    },
  });
  page = await app.firstWindow();
  await page.waitForSelector('#tree');
}

/**
 * Saving a VPN offers to install what this computer lacks, right away: where something is
 * missing (it is on CI), check the offer and cancel it. Never clicks Install: that would run
 * the real package manager.
 */
async function dismissInstallOffer(text: string): Promise<void> {
  const offer = page.locator('dialog.install[open]');
  const shown = await offer.waitFor({ timeout: 3000 }).then(
    () => true,
    () => false,
  );
  if (!shown) return;
  await expect(offer).toContainText(text);
  await expect(offer).not.toContainText('[install:');
  await offer.getByRole('button', { name: /Cancel|Close/ }).click();
  await expect(offer).toHaveCount(0);
}

async function fill(fields: Record<string, string>): Promise<void> {
  const dlg = page.locator('dialog[open]');
  for (const [name, value] of Object.entries(fields)) {
    const el = dlg.locator(`[name="${name}"]`);
    if ((await el.evaluate((e) => e.tagName)) === 'SELECT') await el.selectOption(value);
    else await el.fill(value);
  }
  await dlg.getByRole('button', { name: 'Save' }).click();
}

async function addGroup(name: string, vpn?: string): Promise<void> {
  await page.click('#add-group');
  await fill(vpn ? { name, vpnId: await optionValue('vpnId', vpn) } : { name });
  await expect(page.locator('dialog[open]')).toHaveCount(0);
}

async function optionValue(select: string, label: string): Promise<string> {
  return page
    .locator(`dialog[open] [name="${select}"] option`, { hasText: label })
    .getAttribute('value') as Promise<string>;
}

/** Picks an item from the gear menu. */
async function openMenu(item: string): Promise<void> {
  await page.click('#settings');
  await page.getByRole('menuitem', { name: item }).click();
}

test.beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'moba-e2e-'));
  await launch();
});

test.afterEach(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('starts with an empty workspace', async () => {
  await expect(page).toHaveTitle('MobaLinux');
  await expect(page.locator('#empty')).toBeVisible();
  await expect(page.locator('.session')).toHaveCount(0);
});

test('creates, edits, filters and deletes sessions in groups', async () => {
  await addGroup('Site A');
  await page.click('#add-session');
  await fill({
    name: 'web01',
    protocol: 'ssh',
    host: '10.0.0.5',
    groupId: await optionValue('groupId', 'Site A'),
  });
  await page.click('#add-session');
  await fill({ name: 'intranet', protocol: 'web', url: 'https://intranet.lan' });

  const group = page.locator('.group', { hasText: 'Site A' });
  await expect(group.locator('.session')).toHaveText(/web01/);
  await expect(page.locator('.group', { hasText: 'Ungrouped' }).locator('.session')).toHaveText(
    /intranet/,
  );

  await page.fill('#filter', 'intra');
  await expect(page.locator('.session')).toHaveCount(1);
  await page.fill('#filter', '');

  await page.locator('.session', { hasText: 'web01' }).hover();
  await page.locator('.session', { hasText: 'web01' }).getByTitle('Edit').click();
  await fill({ name: 'web01-renamed' });
  await expect(page.locator('.session', { hasText: 'web01-renamed' })).toHaveCount(1);

  page.once('dialog', (d) => d.accept());
  await page.locator('.session', { hasText: 'intranet' }).hover();
  await page.locator('.session', { hasText: 'intranet' }).getByTitle('Delete').click();
  await expect(page.locator('.session')).toHaveCount(1);
});

test.describe('sidebar', () => {
  /** Adds sessions straight through the API to keep these tests quick. */
  async function seed(): Promise<void> {
    await page.evaluate(async () => {
      const m = (window as unknown as { moba: MobaApi }).moba;
      const core = await m.saveGroup({ name: 'Core' });
      const lab = await m.saveGroup({ name: 'Lab' });
      const ssh = (name: string, groupId?: string) =>
        m.saveSession({ name, protocol: 'ssh', host: '10.0.0.1', groupId });
      await ssh('core-1', core.id);
      await ssh('core-2', core.id);
      await m.saveSession(
        { name: 'core-3', protocol: 'rdp', host: '10.0.0.3', groupId: core.id },
        'pw',
      );
      await m.saveSession({
        name: 'core-web',
        protocol: 'web',
        url: 'https://10.0.0.4',
        groupId: core.id,
      });
      await ssh('lab-1', lab.id);
      await ssh('laptop');
    });
    await page.reload();
    await page.waitForSelector('#tree .group');
  }
  const head = (name: string) => page.locator('.group-head', { hasText: name });
  const row = (name: string) => page.locator('.session', { hasText: name });

  test('shows a symbol per service', async () => {
    await seed();
    await expect(row('core-1').locator('.proto.ssh svg')).toBeVisible();
    await expect(row('core-3').locator('.proto')).toHaveAttribute('title', 'RDP');
    await expect(row('core-web').locator('.proto')).toHaveAttribute('title', 'Web');
    await expect(head('Core').locator('.count')).toHaveText('4');
  });

  test('rows keep their height when hover buttons appear', async () => {
    await seed();
    const before = (await head('Core').boundingBox())!.height;
    await head('Core').hover();
    await expect(head('Core').locator('.actions')).toBeVisible();
    expect((await head('Core').boundingBox())!.height).toBe(before);
  });

  test('collapses groups, remembers it, and opens them while filtering', async () => {
    await seed();
    await head('Core').click();
    await expect(head('Core')).toHaveAttribute('aria-expanded', 'false');
    await expect(row('core-1')).toHaveCount(0);
    await expect(row('lab-1')).toBeVisible();

    await app.close();
    await launch();
    await expect(head('Core')).toHaveAttribute('aria-expanded', 'false');
    await expect(row('core-1')).toHaveCount(0);

    await page.fill('#filter', 'core-2');
    await expect(row('core-2')).toBeVisible();
    await expect(page.locator('.group-head')).toHaveCount(1); // groups without matches hide
    await page.fill('#filter', '');
    await expect(row('core-2')).toHaveCount(0);

    // Some groups are open, so the button collapses everything first, then expands.
    await page.getByTitle('Collapse all groups').click();
    await expect(page.locator('.session')).toHaveCount(0);
    await page.getByTitle('Expand all groups').click();
    await expect(page.locator('.session')).toHaveCount(6);
  });

  test('deletes several sessions at once, with their saved passwords', async () => {
    await seed();
    const secret = () =>
      readdirSync(dataDir).filter((f) => f.startsWith('secret-') && f !== 'secret-tool').length;
    expect(secret()).toBe(1);

    // Ctrl+click starts selecting; Shift+click selects a range.
    await row('core-1').click({ modifiers: ['Control'] });
    await expect(page.locator('#selection')).toContainText('1 selected');
    await row('core-3').click({ modifiers: ['Shift'] });
    await expect(page.locator('#selection')).toContainText('3 selected');
    await expect(head('Core').locator('input.pick')).toHaveJSProperty('indeterminate', true);
    // A group's checkbox selects all of it.
    await head('Lab').locator('input.pick').check();
    await expect(page.locator('#selection')).toContainText('4 selected');

    let message = '';
    page.once('dialog', (d) => ((message = d.message()), d.accept()));
    await page.locator('#selection').getByRole('button', { name: 'Delete' }).click();
    await expect(page.locator('#toast')).toContainText('Deleted 4 sessions');
    expect(message).toContain('core-2');
    expect(message).toContain('lab-1');
    await expect(page.locator('.session')).toHaveText([/core-web/, /laptop/]);
    await expect(page.locator('#selection')).toBeHidden();
    expect(secret()).toBe(0);
  });

  test('Select mode can be cancelled without deleting', async () => {
    await seed();
    await page.getByTitle('Select sessions').click();
    await row('laptop').click();
    await page.locator('#selection').getByRole('button', { name: 'All' }).click();
    await expect(page.locator('#selection')).toContainText('6 selected');
    page.once('dialog', (d) => d.dismiss());
    await page.locator('#selection').getByRole('button', { name: 'Delete' }).click();
    await page.locator('#selection').getByRole('button', { name: 'Done' }).click();
    await expect(page.locator('.pick')).toHaveCount(0);
    await expect(page.locator('.session')).toHaveCount(6);
  });
});

test('shows validation errors in the form', async () => {
  await page.click('#add-session');
  await fill({ name: 'bad', protocol: 'ssh', host: 'not a host' });
  await expect(page.locator('dialog[open] .error')).toHaveText('A valid host is required');
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.session')).toHaveCount(0);
});

test('hides protocol-specific fields', async () => {
  await page.click('#add-session');
  const host = page.locator('dialog[open] label', { has: page.locator('[name="host"]') });
  const url = page.locator('dialog[open] label', { has: page.locator('[name="url"]') });
  await expect(host).toBeVisible();
  await expect(url).toBeHidden();
  await page.locator('dialog[open] [name="protocol"]').selectOption('web');
  await expect(host).toBeHidden();
  await expect(url).toBeVisible();
});

test('persists the workspace across restarts', async () => {
  await addGroup('Persisted');
  await app.close();
  await launch();
  await expect(page.locator('.group', { hasText: 'Persisted' })).toHaveCount(1);
});

test.describe('connections', () => {
  let ssh: TestSshServer;
  test.beforeAll(async () => (ssh = await startSshServer({ banner: 'hello from e2e\r\n' })));
  test.afterAll(() => ssh.close());

  test('opens an SSH terminal tab and closes it', async () => {
    await page.click('#add-session');
    await fill({
      name: 'local',
      protocol: 'ssh',
      host: '127.0.0.1',
      port: String(ssh.port),
      username: 'me',
    });
    await page.locator('.session', { hasText: 'local' }).dblclick();
    await expect(page.locator('.tab.active')).toHaveText(/local/);
    await expect(page.locator('#empty')).toBeHidden();
    await expect(page.locator('.view.active .xterm-rows')).toContainText('hello from e2e');
    await page.keyboard.type('typed-text');
    await expect(page.locator('.view.active .xterm-rows')).toContainText('typed-text');
    // Every terminal row fits inside the visible area: none is cut off at the bottom.
    const { rows, room } = await page.locator('.view.active .term').evaluate((el) => {
      const screen = el.querySelector('.xterm-screen')!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return {
        rows: screen.bottom,
        room: box.bottom - parseFloat(getComputedStyle(el).paddingBottom),
      };
    });
    expect(rows).toBeLessThanOrEqual(room + 0.5);
    await page.locator('.tab.active').getByTitle('Close').click();
    await expect(page.locator('#empty')).toBeVisible();
  });

  test('shows terminals side by side and in a grid', async () => {
    for (const name of ['left', 'right', 'third']) {
      await page.click('#add-session');
      await fill({
        name,
        protocol: 'ssh',
        host: '127.0.0.1',
        port: String(ssh.port),
        username: 'me',
      });
      await page.locator('.session', { hasText: name }).dblclick();
      await expect(page.locator('.view.active .xterm-rows')).toContainText('hello from e2e');
    }
    const shown = page.locator('#views > .view.shown');
    await expect(shown).toHaveCount(1);

    await page.click('#layout');
    await page.getByRole('menuitem', { name: 'Side by side' }).click();
    await expect(shown).toHaveCount(2);
    const boxes = await Promise.all([0, 1].map(async (i) => (await shown.nth(i).boundingBox())!));
    const [a, b] = boxes.sort((p, q) => p.x - q.x);
    expect(b.x).toBeGreaterThan(a.x + a.width - 2);
    expect(Math.abs(a.y - b.y)).toBeLessThan(2);

    // Clicking a pane focuses it; typing goes to that terminal only.
    const other = page.locator('#views > .view.shown:not(.active)');
    const name = (await page.locator('.tab.shown').textContent())!.replace('×', '');
    await other.locator('.term').click();
    await expect(page.locator('.tab.active')).toHaveText(new RegExp(name));
    await page.keyboard.type('only-here');
    await expect(page.locator('.view.active .xterm-rows')).toContainText('only-here');
    await expect(page.locator('#views > .view.shown:not(.active) .xterm-rows')).not.toContainText(
      'only-here',
    );

    // A tab that isn't shown goes into the focused pane, replacing what was there.
    const hidden = page.locator('.tab:not(.active):not(.shown)');
    await expect(hidden).toHaveCount(1);
    const replaced = (await page.locator('.tab.active').textContent())!.replace('×', '');
    await hidden.click();
    await expect(shown).toHaveCount(2);
    await expect(page.locator('.tab', { hasText: replaced })).not.toHaveClass(/active|shown/);
    await expect(page.locator('.view.active .xterm-rows')).not.toContainText('only-here');

    await page.click('#layout');
    await page.getByRole('menuitem', { name: 'Grid of four' }).click();
    await expect(shown).toHaveCount(3);
    // Every terminal fits its pane.
    for (const pane of await shown.all()) {
      const fits = await pane.locator('.term').evaluate((el) => {
        const screen = el.querySelector('.xterm-screen')!.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return screen.bottom <= box.bottom + 0.5 && screen.right <= box.right + 0.5;
      });
      expect(fits).toBe(true);
    }

    // The layout is remembered; closing tabs lets the others fill the space.
    await page.reload();
    await page.waitForSelector('#tree');
    await expect(page.locator('#layout')).toHaveAttribute('title', /Grid of four/);
    await page.click('#layout');
    await page.getByRole('menuitem', { name: 'One at a time' }).click();
  });

  test('asks for the password in the terminal when none is saved', async () => {
    const locked = await startSshServer({ password: 'right-pw', banner: 'logged in\r\n' });
    try {
      await page.click('#add-session');
      await fill({
        name: 'locked',
        protocol: 'ssh',
        host: '127.0.0.1',
        port: String(locked.port),
        username: 'noc',
      });
      await page.locator('.session', { hasText: 'locked' }).dblclick();
      const term = page.locator('.view.active .xterm-rows');
      await expect(term).toContainText("noc@127.0.0.1's password:");
      await page.locator('.view.active .xterm-helper-textarea').focus();
      await page.keyboard.type('wrong');
      await page.keyboard.press('Enter');
      await expect(term).toContainText('Permission denied, please try again.');
      await page.keyboard.type('right-pw');
      await page.keyboard.press('Enter');
      await expect(term).toContainText('logged in');
      await expect(term).not.toContainText('right-pw');
    } finally {
      void locked.close(); // finishes once the app disconnects
    }
  });

  test('uses a password saved in the keyring without asking', async () => {
    const locked = await startSshServer({ password: 'saved-pw', banner: 'auto login ok\r\n' });
    try {
      await page.click('#add-session');
      await fill({
        name: 'saved',
        protocol: 'ssh',
        host: '127.0.0.1',
        port: String(locked.port),
        username: 'noc@example',
        password: 'saved-pw',
      });
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      await page.locator('.session', { hasText: 'saved' }).dblclick();
      const term = page.locator('.view.active .xterm-rows');
      await expect(term).toContainText('auto login ok');
      await expect(term).not.toContainText('password:');
    } finally {
      void locked.close(); // finishes once the app disconnects
    }
  });

  test('protects saved passwords with a master password', async () => {
    const locked = await startSshServer({ password: 'saved-pw', banner: 'auto login ok\r\n' });
    try {
      await page.click('#add-session');
      await fill({
        name: 'vaulted',
        protocol: 'ssh',
        host: '127.0.0.1',
        port: String(locked.port),
        username: 'admin',
        password: 'saved-pw',
      });
      const inKeyring = () =>
        readdirSync(dataDir).filter((f) => f.startsWith('secret-application'));
      await expect.poll(() => inKeyring().length).toBe(1);

      await openMenu('Passwords…');
      const dlg = page.locator('#dialog');
      await expect(dlg).toContainText('1 saved password is kept in your desktop keyring');
      await dlg.locator('[name="master"]').fill('master-pw-1');
      await dlg.locator('[name="again"]').fill('master-pw-2');
      await dlg.getByRole('button', { name: 'Set master password' }).click();
      await expect(dlg.locator('.error')).toHaveText(/different/);
      await dlg.locator('[name="again"]').fill('master-pw-1');
      await dlg.getByRole('button', { name: 'Set master password' }).click();
      await expect(dlg).not.toBeVisible();
      // Moved out of the keyring into the encrypted vault.
      await expect.poll(() => inKeyring().length).toBe(0);
      const vaultText = readFileSync(join(dataDir, 'vault.json'), 'utf8');
      expect(vaultText).not.toContain('saved-pw');

      // Viewing needs the master password again.
      await openMenu('Passwords…');
      await dlg.locator('[name="master"]').fill('wrong-password');
      await dlg.getByRole('button', { name: 'Show passwords' }).click();
      await expect(dlg.locator('.error')).toHaveText(/Wrong master password/);
      await dlg.locator('[name="master"]').fill('master-pw-1');
      await dlg.getByRole('button', { name: 'Show passwords' }).click();
      const row = dlg.locator('.pw-row', { hasText: 'vaulted' });
      await expect(row.locator('.secret')).not.toHaveText('saved-pw');
      await row.getByRole('button', { name: 'Show' }).click();
      await expect(row.locator('.secret')).toHaveText('saved-pw');
      await dlg.getByRole('button', { name: 'Close' }).click();

      // After a restart the app asks once, then connects with the saved password.
      await app.close();
      await launch();
      await page.locator('.session', { hasText: 'vaulted' }).dblclick();
      const prompt = page.locator('#prompt');
      await expect(prompt).toContainText('Unlock saved passwords');
      await prompt.locator('[name="password"]').fill('not-it-at-all');
      await prompt.getByRole('button', { name: 'Unlock' }).click();
      await expect(prompt).toContainText('Wrong password');
      await prompt.locator('[name="password"]').fill('master-pw-1');
      await prompt.getByRole('button', { name: 'Unlock' }).click();
      await expect(page.locator('.view.active .xterm-rows')).toContainText('auto login ok');
    } finally {
      void locked.close();
    }
  });

  test('exports sessions with passwords, encrypted, and imports them back', async () => {
    await page.click('#add-session');
    await fill({
      name: 'core-rtr',
      protocol: 'ssh',
      host: '10.20.30.1',
      username: 'admin',
      password: 'router-pw',
    });
    await page.click('#add-session');
    await fill({ name: 'switch', protocol: 'telnet', host: '10.20.30.2' });
    const file = join(dataDir, 'backup.json');
    await app.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as never;
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as never;
    }, file);

    await openMenu('Export sessions…');
    const dlg = page.locator('#dialog');
    await dlg.locator('[name="passwords"]').check();
    await dlg.locator('[name="exportPassword"]').fill('export-pw-1');
    await dlg.locator('[name="again"]').fill('export-pw-1');
    await dlg.getByRole('button', { name: 'Export…' }).click();
    await expect(page.locator('#toast')).toContainText('Exported 2 sessions and 1 password');
    const text = readFileSync(file, 'utf8');
    for (const leak of ['router-pw', '10.20.30.1', 'core-rtr']) expect(text).not.toContain(leak);

    // Start over on a "new computer" and import.
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, 'backup.json'), text);
    await launch();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as never;
    }, file);
    await openMenu('Import sessions…');
    const prompt = page.locator('#prompt');
    await prompt.locator('[name="password"]').fill('export-pw-1');
    await prompt.getByRole('button', { name: 'Import' }).click();
    await expect(page.locator('#toast')).toContainText(
      'Imported 2 sessions, 0 groups and 1 password',
    );
    await expect(page.locator('.session')).toHaveCount(2);
    const saved = await page.evaluate(async () =>
      (await (window as unknown as { moba: MobaApi }).moba.config()).sessions.map((s) => [
        s.name,
        !!s.hasPassword,
      ]),
    );
    expect(saved.sort()).toEqual([
      ['core-rtr', true],
      ['switch', false],
    ]);
    await expect
      .poll(() => readdirSync(dataDir).filter((f) => f.startsWith('secret-application')).length)
      .toBe(1);
  });

  test("shows the server's CPU, memory and disk under the terminal", async () => {
    const linux = await startSshServer({ banner: 'stats host\r\n', exec: 'local' });
    try {
      await page.click('#add-session');
      await fill({
        name: 'linux-box',
        protocol: 'ssh',
        host: '127.0.0.1',
        port: String(linux.port),
      });
      await page.locator('.session', { hasText: 'linux-box' }).dblclick();
      const bar = page.locator('.view.active .stats-bar');
      await expect(bar.locator('.stat[title="Memory"] .value')).toHaveText(/ \/ /);
      await expect(bar.locator('.stat[title="CPU"] .value')).toHaveText(/^\d+%$/, {
        timeout: 15_000,
      });
      await expect(bar.locator('.stat[title^="Disk"]')).toBeVisible();
      // The terminal still fits above the bar.
      const fits = await page.locator('.view.active .term').evaluate((el) => {
        const screen = el.querySelector('.xterm-screen')!.getBoundingClientRect();
        return screen.bottom <= el.getBoundingClientRect().bottom + 0.5;
      });
      expect(fits).toBe(true);
    } finally {
      void linux.close();
    }
  });

  test('explains a dropped connection and reconnects on Enter', async () => {
    await page.click('#add-session');
    await fill({ name: 'flaky', protocol: 'ssh', host: '127.0.0.1', port: String(ssh.port) });
    await page.locator('.session', { hasText: 'flaky' }).dblclick();
    const term = page.locator('.view.active .xterm-rows');
    await expect(term).toContainText('hello from e2e');
    ssh.dropAll();
    await expect(term).toContainText('[Connection closed by the server] Press Enter to reconnect.');
    await page.locator('.view.active .xterm-helper-textarea').focus();
    await page.keyboard.press('Enter');
    await expect(term).toContainText('Reconnecting to 127.0.0.1');
    await expect(term.getByText('hello from e2e')).toHaveCount(2);
    await page.keyboard.type('back-again');
    await expect(term).toContainText('back-again');
  });

  test('shows SSH errors inside the terminal', async () => {
    await page.click('#add-session');
    await fill({ name: 'dead', protocol: 'ssh', host: '127.0.0.1', port: '1' });
    await page.locator('.session', { hasText: 'dead' }).dblclick();
    await expect(page.locator('.view.active .xterm-rows')).toContainText('ECONNREFUSED');
  });

  test('opens a web session in the built-in browser', async () => {
    const server = http.createServer((_req, res) =>
      res.end('<title>Router</title><h1>router admin</h1>'),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      await page.click('#add-session');
      await fill({ name: 'router', protocol: 'web', url });
      await page.locator('.session', { hasText: 'router' }).dblclick();
      const view = page.locator('.view.active webview');
      await expect(view).toHaveAttribute('partition', 'persist:direct');
      await expect
        .poll(() => view.evaluate((w: Electron.WebviewTag) => w.getTitle()), { timeout: 15_000 })
        .toBe('Router');
      await expect(page.locator('.view.active .web-bar input')).toHaveValue(url);
    } finally {
      server.close();
    }
  });
});

test.describe('files over SFTP', () => {
  let ssh: TestSshServer;
  let root: string;

  test.beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'moba-e2e-sftp-'));
    ssh = await startSshServer({ sftpRoot: root });
  });
  test.afterAll(async () => {
    void ssh.close();
    rmSync(root, { recursive: true, force: true });
  });

  test.beforeEach(async () => {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, 'etc'), { recursive: true });
    writeFileSync(join(root, 'etc', 'motd'), 'Welcome\n');
    writeFileSync(join(root, 'readme.txt'), 'hi');
    await page.click('#add-session');
    await fill({ name: 'files', protocol: 'ssh', host: '127.0.0.1', port: String(ssh.port) });
    await page.locator('.session', { hasText: 'files' }).dblclick();
    await expect(page.locator('.view.active .files .path')).toHaveValue('/');
  });

  const file = (name: string) => page.locator(`.view.active .file[data-name="${name}"]`);
  const rowAction = async (name: string, action: string) => {
    await file(name).hover();
    await file(name).getByTitle(action).click();
  };
  const pick = (item: string | RegExp) => page.getByRole('menuitem', { name: item }).click();
  const rowMenu = async (name: string, item: string | RegExp) => {
    await file(name).click({ button: 'right' });
    await pick(item);
  };
  const barMenu = async (title: string | RegExp, item: string | RegExp) => {
    await page.locator('.view.active .files-bar').getByTitle(title).click();
    await pick(item);
  };
  const answer = async (text: string) => {
    await page.locator('dialog[open] input').fill(text);
    await page.locator('dialog[open]').getByRole('button', { name: 'OK' }).click();
  };

  test('browses folders and shows sizes', async () => {
    await expect(page.locator('.view.active .file .name')).toHaveText(['etc', 'readme.txt']);
    await expect(page.locator('.view.active .file.dir .kind')).toHaveCount(1);
    await expect(file('readme.txt').locator('.size')).toHaveText('2 B');
    await file('etc').dblclick();
    await expect(page.locator('.view.active .files .path')).toHaveValue('/etc');
    await expect(file('motd')).toBeVisible();
    await page.locator('.view.active').getByTitle('Parent folder').click();
    await expect(page.locator('.view.active .files .path')).toHaveValue('/');
  });

  test('edits a remote file and saves with Ctrl+S', async () => {
    await file('etc').dblclick();
    await file('motd').dblclick();
    const editor = page.locator('.view.active .cm-content');
    await expect(editor).toHaveText('Welcome');
    await editor.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Authorised access only');
    await expect(page.locator('.tab.active')).toHaveText(/● motd/);
    await page.keyboard.press('Control+s');
    await expect(page.locator('.tab.active')).not.toHaveText(/●/);
    expect(readFileSync(join(root, 'etc', 'motd'), 'utf8')).toBe('Authorised access only');
  });

  test('highlights syntax by file type', async () => {
    writeFileSync(join(root, 'deploy.sh'), '#!/bin/sh\n# deploy\necho "hi"\n');
    await page.locator('.view.active').getByTitle('Refresh').click();
    await file('deploy.sh').dblclick();
    await expect(page.locator('.view.active .cm-line').nth(1)).toHaveText('# deploy');
    const color = await page
      .locator('.view.active .cm-line')
      .nth(1)
      .locator('span')
      .first()
      .evaluate((el) => getComputedStyle(el).fontStyle);
    expect(color).toBe('italic');
    await expect(page.locator('.view.active .cm-lineNumbers')).toBeVisible();
  });

  test('warns before closing an editor with unsaved changes', async () => {
    await file('readme.txt').dblclick();
    await page.locator('.view.active .cm-content').click();
    await page.keyboard.type('changed');
    page.once('dialog', (d) => d.dismiss());
    await page.locator('.tab.active').getByTitle('Close').click();
    await expect(page.locator('.tab.active')).toHaveText(/readme.txt/);
    page.once('dialog', (d) => d.accept());
    await page.locator('.tab.active').getByTitle('Close').click();
    await expect(page.locator('.tab', { hasText: 'readme.txt' })).toHaveCount(0);
    expect(readFileSync(join(root, 'readme.txt'), 'utf8')).toBe('hi');
  });

  test('uploads and downloads', async () => {
    const upload = join(dataDir, 'site.tar.gz');
    writeFileSync(upload, 'archive-bytes');
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
    }, upload);
    await barMenu(/^Upload/, 'Upload files…');
    await expect(file('site.tar.gz')).toBeVisible();
    expect(readFileSync(join(root, 'site.tar.gz'), 'utf8')).toBe('archive-bytes');

    const target = join(dataDir, 'downloaded.txt');
    await app.evaluate(({ dialog }, p) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: p });
    }, target);
    await rowAction('readme.txt', 'Download');
    await expect(page.locator('#toast')).toContainText(`Saved to ${target}`);
    expect(readFileSync(target, 'utf8')).toBe('hi');
  });

  test('creates, renames and deletes', async () => {
    await barMenu('New file or folder', 'New folder…');
    await answer('backups');
    await expect(file('backups')).toBeVisible();

    await rowMenu('readme.txt', 'Rename…');
    await answer('README.md');
    await expect(file('README.md')).toBeVisible();
    expect(existsSync(join(root, 'README.md'))).toBe(true);

    page.once('dialog', (d) => d.accept());
    await rowMenu('README.md', /^Delete/);
    await expect(file('README.md')).toHaveCount(0);
    expect(existsSync(join(root, 'README.md'))).toBe(false);
  });

  test('collapses to a rail and remembers it for new tabs', async () => {
    const panel = page.locator('.view.active .files');
    await page.locator('.view.active').getByTitle('Hide files').click();
    await expect(panel).toHaveClass(/collapsed/);
    await expect(panel.locator('.file-list')).toBeHidden();
    expect((await panel.boundingBox())!.width).toBeLessThan(40);

    await page.locator('.session', { hasText: 'files' }).dblclick();
    await expect(page.locator('.view.active .files')).toHaveClass(/collapsed/);

    await page.locator('.view.active').getByTitle('Show files').click();
    await expect(page.locator('.view.active .files')).not.toHaveClass(/collapsed/);
    await expect(page.locator('.view.active .file-list')).toBeVisible();
  });

  test('resizes by dragging its edge', async () => {
    const panel = page.locator('.view.active .files');
    const before = (await panel.boundingBox())!;
    const grip = (await panel.locator('.grip').boundingBox())!;
    await page.mouse.move(grip.x + 2, grip.y + 50);
    await page.mouse.down();
    await page.mouse.move(grip.x + 82, grip.y + 50, { steps: 5 });
    await page.mouse.up();
    expect((await panel.boundingBox())!.width).toBeCloseTo(before.width + 80, -1);
  });

  test('uploads a whole folder', async () => {
    const folder = join(dataDir, 'site');
    mkdirSync(join(folder, 'css'), { recursive: true });
    writeFileSync(join(folder, 'index.html'), '<h1>x</h1>');
    writeFileSync(join(folder, 'css', 'app.css'), 'body{}');
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
    }, folder);
    await barMenu(/^Upload/, 'Upload folder…');
    await expect(file('site')).toBeVisible();
    expect(readFileSync(join(root, 'site', 'css', 'app.css'), 'utf8')).toBe('body{}');
  });

  test('edits in the system editor and uploads each save', async () => {
    await app.evaluate(({ shell }) => {
      shell.openPath = async (p: string) => {
        (globalThis as { opened?: string }).opened = p;
        return '';
      };
    });
    await file('etc').dblclick();
    await rowMenu('motd', /^Open in my editor/);
    let local = '';
    await expect
      .poll(
        async () =>
          (local = await app.evaluate(() => (globalThis as { opened?: string }).opened ?? '')),
      )
      .toMatch(/motd$/);
    writeFileSync(local, 'edited elsewhere\n');
    await expect(page.locator('#toast')).toContainText('Uploaded /etc/motd');
    expect(readFileSync(join(root, 'etc', 'motd'), 'utf8')).toBe('edited elsewhere\n');
  });

  test('creates a new file from the right-click menu on empty space', async () => {
    const list = (await page.locator('.view.active .file-list').boundingBox())!;
    await page.mouse.click(list.x + 20, list.y + list.height - 10, { button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Upload files…' })).toBeVisible();
    await pick('New file…');
    await answer('notes.conf');
    await expect(page.locator('.tab.active')).toHaveText(/notes\.conf/);
    await page.locator('.view.active .cm-content').click();
    await page.keyboard.type('listen 80;');
    await page.keyboard.press('Control+s');
    await expect(page.locator('#toast')).toContainText('Saved /notes.conf');
    expect(readFileSync(join(root, 'notes.conf'), 'utf8')).toBe('listen 80;');
  });

  test('uses my own editor command, also on double-click', async () => {
    const editor = join(dataDir, 'my-editor');
    writeFileSync(editor, `#!/bin/sh\necho "$2" > "${dataDir}/opened"\n`);
    chmodSync(editor, 0o755);
    await openMenu('Settings…');
    const dlg = page.locator('dialog[open]');
    await dlg.locator('[name="editor"]').selectOption({ label: 'Custom command…' });
    await dlg.locator('[name="editorCommand"]').fill(`${editor} --wait {file}`);
    await dlg.locator('[name="doubleClick"]').selectOption('external');
    await dlg.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#toast')).toContainText('Settings saved');

    await file('etc').dblclick();
    await file('motd').dblclick();
    await expect(page.locator('#toast')).toContainText('Opened in my-editor');
    const opened = join(dataDir, 'opened');
    await expect.poll(() => existsSync(opened)).toBe(true);
    const local = readFileSync(opened, 'utf8').trim();
    expect(local).toMatch(/motd$/);
    writeFileSync(local, 'from my editor\n');
    await expect(page.locator('#toast')).toContainText('Uploaded /etc/motd');
    expect(readFileSync(join(root, 'etc', 'motd'), 'utf8')).toBe('from my editor\n');
  });

  test('keeps the terminal alive when the file connection drops', async () => {
    await file('readme.txt').dblclick();
    await page.locator('.tab', { hasText: 'files' }).click();
    ssh.dropSftp();
    await page.locator('.view.active .xterm-helper-textarea').focus();
    await page.keyboard.type('still-here');
    await expect(page.locator('.view.active .xterm-rows')).toContainText('still-here');
    await page.locator('.view.active').getByTitle('Refresh').click();
    await expect(file('readme.txt')).toBeVisible();
  });
});

test('changes theme and fonts, previews live and remembers them', async () => {
  const cssVar = (name: string) =>
    page.evaluate(
      (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(),
      name,
    );
  await openMenu('Settings…');
  const dlg = page.locator('dialog[open]');
  await dlg.locator('[name="theme"]').selectOption('tokyo-night');
  await expect.poll(() => cssVar('--bg')).toBe('#1a1b26');
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => cssVar('--bg')).toBe('#15171c');

  await openMenu('Settings…');
  await dlg.locator('[name="theme"]').selectOption('catppuccin-latte');
  await dlg.locator('[name="font"]').selectOption('Hack');
  await dlg.locator('[name="fontSize"]').fill('15');
  await dlg.locator('[name="uiFont"]').selectOption('mono');
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#toast')).toContainText('Settings saved');
  expect(await page.evaluate(() => document.fonts.check('15px Hack'))).toBe(true);

  await app.close();
  await launch();
  await expect.poll(() => cssVar('--bg')).toBe('#eff1f5');
  expect(await cssVar('--mono-size')).toBe('15px');
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain('Hack');
  expect(await page.evaluate(() => document.documentElement.dataset.mode)).toBe('light');
});

test('logs in to a Telnet device automatically', async () => {
  const device = await startTelnetDevice({ username: 'admin', password: 'tel-pw' });
  try {
    await page.click('#add-session');
    await fill({
      name: 'switch',
      protocol: 'telnet',
      host: '127.0.0.1',
      port: String(device.port),
      username: 'admin',
      password: 'tel-pw',
    });
    await expect(page.locator('.session', { hasText: 'switch' })).toHaveAttribute(
      'data-protocol',
      'telnet',
    );
    await expect(page.locator('.session', { hasText: 'switch' }).locator('.proto')).toHaveAttribute(
      'title',
      'Telnet',
    );
    await page.locator('.session', { hasText: 'switch' }).dblclick();
    const term = page.locator('.view.active .xterm-rows');
    await expect(term).toContainText('Welcome');
    await expect(term).not.toContainText('tel-pw');
    await expect(page.locator('.view.active .files')).toHaveCount(0);
    await page.locator('.view.active .xterm-helper-textarea').focus();
    await page.keyboard.type('show version');
    await page.keyboard.press('Enter');
    await expect(term).toContainText('show version');
    expect(device.seen.lines).toEqual(['admin', 'tel-pw', 'show version']);
    expect(device.seen.termType).toBe('XTERM-256COLOR');
    device.dropAll();
    await expect(term).toContainText('Press Enter to reconnect.');
  } finally {
    await device.close();
  }
});

test.describe('websites', () => {
  const webview = () => page.locator('.view.active webview');
  const title = () => webview().evaluate((w: Electron.WebviewTag) => w.getTitle());

  async function openSite(url: string): Promise<void> {
    await page.click('#add-session');
    await fill({ name: 'site', protocol: 'web', url });
    await page.locator('.session', { hasText: 'site' }).dblclick();
  }

  test('asks before trusting a self-signed certificate and remembers it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moba-cert-'));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=router.lan',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
      ],
      { stdio: 'ignore' },
    );
    const server = https.createServer(
      { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) },
      (_req, res) => res.end('<title>Secure router</title>ok'),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      await openSite(`https://127.0.0.1:${port}/`);
      const prompt = page.locator('#prompt[open]');
      await expect(prompt).toContainText('Untrusted certificate');
      await expect(prompt).toContainText('router.lan');
      await prompt.getByRole('button', { name: 'Trust and continue' }).click();
      await expect.poll(title, { timeout: 15_000 }).toBe('Secure router');
      const saved = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
      expect(Object.keys(saved.trustedCerts)).toEqual([`127.0.0.1:${port}`]);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('asks for a login when a site uses HTTP authentication', async () => {
    const server = http.createServer((req, res) => {
      const ok =
        req.headers.authorization === `Basic ${Buffer.from('admin:pw').toString('base64')}`;
      if (ok) return res.end('<title>Logged in</title>');
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Switch"' }).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      await openSite(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      const prompt = page.locator('#prompt[open]');
      await expect(prompt).toContainText('Switch');
      await prompt.locator('[name="username"]').fill('admin');
      await prompt.locator('[name="password"]').fill('pw');
      await prompt.getByRole('button', { name: 'Sign in' }).click();
      await expect.poll(title, { timeout: 15_000 }).toBe('Logged in');
    } finally {
      server.close();
    }
  });

  test('explains a refused connection and offers the other scheme', async () => {
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    await openSite(`http://127.0.0.1:${port}/`);
    const box = page.locator('.view.active .web-error');
    await expect(box).toBeVisible({ timeout: 15_000 });
    await expect(box).toContainText('Nothing accepted the connection');
    await expect(box.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(box.getByRole('button', { name: 'Try https://' })).toBeVisible();
  });
});

test.describe('VPN', () => {
  test('a session behind a VPN never connects directly when the tunnel fails', async () => {
    await page.click('#add-vpn');
    await fill({ name: 'office', kind: 'wireguard', configPath: '/nonexistent/office.conf' });
    await expect(page.locator('#vpns li', { hasText: 'office' })).toHaveCount(1);

    await addGroup('Behind VPN', 'office');
    await expect(page.locator('.group', { hasText: 'Behind VPN · office' })).toHaveCount(1);

    await page.click('#add-session');
    await fill({
      name: 'internal',
      protocol: 'web',
      url: 'http://127.0.0.1:9/',
      groupId: await optionValue('groupId', 'Behind VPN'),
    });
    await page.locator('.session', { hasText: 'internal' }).dblclick();
    await expect(page.locator('#toast.error')).toContainText('wireproxy is not installed');
    await expect(page.locator('#vpns .dot.error')).toHaveCount(1);
    await expect(page.locator('.tab')).toHaveCount(0);
  });

  test('deleting a VPN unlinks it from groups', async () => {
    await page.click('#add-vpn');
    await fill({ name: 'temp', kind: 'openvpn', configPath: '/tmp/x.ovpn' });
    await dismissInstallOffer('OpenVPN needs');
    await addGroup('G', 'temp');
    page.once('dialog', (d) => d.accept());
    await page.locator('#vpns li', { hasText: 'temp' }).hover();
    await page.locator('#vpns li', { hasText: 'temp' }).getByTitle('Delete').click();
    await expect(page.locator('#vpns li')).toHaveCount(0);
    await expect(page.locator('.group .row').first()).toHaveText(/^G/);
    await expect(page.locator('.group', { hasText: '·' })).toHaveCount(0);
  });

  test('terminals and browser tabs can open inside a VPN', async () => {
    await page.click('#add-vpn');
    await fill({ name: 'wg', kind: 'wireguard', configPath: '/nonexistent/wg.conf' });
    await page.click('#add-vpn');
    const dlg = page.locator('dialog[open]');
    await dlg.locator('[name="kind"]').selectOption('wireguard');
    await expect(dlg.locator('[name="routes"]')).toBeHidden();
    await fill({
      name: 'site',
      kind: 'openvpn',
      configPath: '/tmp/site.ovpn',
      routes: '10.0.0.0/8, 192.168.50.0/24',
    });
    await dismissInstallOffer('OpenVPN needs');
    const row = (name: string) => page.locator('#vpns li', { hasText: name });
    await row('site').hover();
    await row('site').getByTitle('Edit').click();
    await expect(dlg.locator('[name="routes"]')).toHaveValue('10.0.0.0/8 192.168.50.0/24');
    await dlg.getByRole('button', { name: 'Cancel' }).click();

    // WireGuard here is a proxy, no namespace: a browser tab, but no terminal.
    await expect(row('wg').getByTitle('Terminal inside this VPN')).toHaveCount(0);
    await expect(row('wg').getByTitle('Browser through this VPN')).toHaveCount(1);
    await expect(row('site').getByTitle('Terminal inside this VPN')).toHaveCount(1);

    const menu = page.locator('.menu');
    await page.click('#new-local');
    await expect(menu.getByRole('menuitem')).toHaveText([/On this computer/, /Inside site/]);
    await menu.getByRole('menuitem', { name: /On this computer/ }).click();
    await expect(page.locator('.tab.active')).toHaveText(/^Local/);

    await page.click('#new-web');
    await expect(menu.getByRole('menuitem')).toHaveText([/Direct/, /Inside wg/, /Inside site/]);
    // Through a VPN that can't come up: an error, never a tab that goes direct.
    await menu.getByRole('menuitem', { name: /Inside wg/ }).click();
    await expect(page.locator('#toast.error')).toContainText('wireproxy is not installed');
    await expect(page.locator('.tab')).toHaveCount(1);
  });

  // Fills in and saves the form only: connecting would ask for the real admin password.
  test('an L2TP VPN keeps its password and key in the keyring', async () => {
    const secrets = () =>
      readdirSync(dataDir).filter((f) => f.startsWith('secret-') && f.includes('vpn-'));
    await page.click('#add-vpn');
    const dlg = page.locator('dialog[open]');
    await dlg.locator('[name="kind"]').selectOption('l2tp');
    await expect(dlg.locator('[name="configPath"]')).toBeHidden();
    await expect(dlg.locator('[name="psk"]')).toBeVisible();
    await dlg.locator('[name="security"]').selectOption('none');
    await expect(dlg.locator('[name="psk"]')).toBeHidden();
    await dlg.locator('[name="security"]').selectOption('ipsec');

    await fill({ name: 'branch', server: 'vpn.example.com', username: 'alice', password: 'pw' });
    await expect(dlg.locator('.error')).toContainText('pre-shared key');
    await fill({ psk: 'shared key' });
    await expect(page.locator('#vpns li', { hasText: 'branch' })).toContainText('l2tp');
    expect(secrets()).toHaveLength(2);
    await dismissInstallOffer('L2TP needs');

    // Editing keeps the saved secrets; switching off IPsec drops the key.
    await page.locator('#vpns li', { hasText: 'branch' }).hover();
    await page.locator('#vpns li', { hasText: 'branch' }).getByTitle('Edit').click();
    await expect(dlg).toContainText('Password (saved');
    await expect(dlg.locator('[name="server"]')).toHaveValue('vpn.example.com');
    await fill({ security: 'none' });
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    expect(secrets()).toHaveLength(1);
    await dismissInstallOffer('L2TP needs');

    page.once('dialog', (d) => d.accept());
    await page.locator('#vpns li', { hasText: 'branch' }).hover();
    await page.locator('#vpns li', { hasText: 'branch' }).getByTitle('Delete').click();
    await expect(page.locator('#vpns li')).toHaveCount(0);
    expect(secrets()).toHaveLength(0);
  });
});

test('opens a local terminal without a saved session', async () => {
  await expect(page.locator('#empty-local')).toBeVisible();
  await page.click('#empty-local');
  await expect(page.locator('.tab.active')).toHaveText(/Local/);
  const term = page.locator('.view.active .xterm-rows');
  await page.locator('.view.active .term').click();
  await page.keyboard.type('echo local-$((40+2))\n');
  await expect(term).toContainText('local-42');
  // Ctrl+Shift+T opens another, even while a terminal has the focus.
  await page.keyboard.press('Control+Shift+T');
  await expect(page.locator('.tab.active')).toHaveText(/Local 2/);
  await expect(page.locator('.tab')).toHaveCount(2);
  // Exiting the shell offers a new one.
  await page.locator('.view.active .term').click();
  await page.keyboard.type('exit\n');
  await expect(page.locator('.view.active .xterm-rows')).toContainText(
    'Press Enter to start a new shell',
  );
});

test('copies and pastes in a terminal with the keyboard and the right-click menu', async () => {
  // A stand-in clipboard, so the test never touches the desktop's real one.
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as { fakeClipboard?: string };
    g.fakeClipboard = 'echo pasted-$((40+2))';
    ipcMain.removeHandler('clipboard:read');
    ipcMain.removeHandler('clipboard:write');
    ipcMain.handle('clipboard:read', () => g.fakeClipboard);
    ipcMain.handle('clipboard:write', (_e, text: string) => void (g.fakeClipboard = text));
  });
  const clip = () => app.evaluate(() => (globalThis as { fakeClipboard?: string }).fakeClipboard);
  await page.click('#empty-local');
  const term = page.locator('.view.active .xterm-rows');
  await page.locator('.view.active .term').click();
  await expect(term).toContainText(/\S/);

  await page.keyboard.press('Control+V');
  await page.keyboard.press('Enter');
  await expect(term).toContainText('pasted-42');
  await page.keyboard.press('Control+Shift+V');
  await page.keyboard.press('Enter');
  await expect(term.getByText('pasted-42')).toHaveCount(2);

  // Ctrl+C without a selection still interrupts.
  await page.keyboard.type('sleep 30');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+C');
  await page.keyboard.type('echo after-$((1+1))\n');
  await expect(term).toContainText('after-2');

  await page.locator('.view.active .term').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Select all/ }).click();
  await page.locator('.view.active .term').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Copy/ }).click();
  await expect.poll(clip).toContain('after-2');
});

test('opens a blank browser tab for any address', async () => {
  const server = http.createServer((_req, res) => res.end('<title>Explored</title>hello'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    await page.click('#empty-web');
    const address = page.locator('.view.active .web-bar input');
    await expect(address).toBeFocused();
    await expect(address).toHaveValue('');
    await expect(page.locator('.view.active webview')).toHaveAttribute(
      'partition',
      'persist:direct',
    );
    await address.fill(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await address.press('Enter');
    // The tab takes the page's title.
    await expect(page.locator('.tab.active')).toHaveText(/Explored/, { timeout: 15_000 });
    // The page has the focus; the shortcut still opens another tab. (Sent the way a real
    // key press reaches a web page: Playwright's own keys take another route.)
    await app.evaluate(({ webContents }) => {
      const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!;
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'B', modifiers: ['control', 'shift'] });
    });
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab.active')).toHaveText(/Browser/);
  } finally {
    server.close();
  }
});

// Only opens and cancels the dialog: Install would run the real package manager.
test('offers to install a missing tool, showing the command first', async () => {
  await app.close();
  await launch({ secretTool: join(dataDir, 'missing', 'secret-tool') });
  await page.click('#add-session');
  await fill({ name: 'pw', protocol: 'ssh', host: '127.0.0.1', password: 'x' });
  const install = page.locator('dialog.install[open]');
  await expect(install).toContainText('Install saved passwords (secret-tool)?');
  await expect(install).toContainText('sudo ');
  await expect(install).not.toContainText('[install:');
  await install.getByRole('button', { name: /Cancel|Close/ }).click();
  await expect(install).toHaveCount(0);
  // The session form is still open with the reason, so nothing typed is lost.
  await expect(page.locator('#dialog .error')).toContainText('needs secret-tool');
  await expect(page.locator('#dialog [name="name"]')).toHaveValue('pw');
});

test('asks about a master password on first start, once', async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir);
  await launch({ firstRun: true });
  const dlg = page.locator('#dialog');
  await expect(dlg).toContainText('Protect your passwords');
  await dlg.getByRole('button', { name: 'Use the desktop keyring' }).click();
  await expect(dlg).not.toBeVisible();
  expect(readFileSync(join(dataDir, 'config.json'), 'utf8')).toContain('"askedMaster": true');
  await app.close();
  await launch({ firstRun: true });
  await page.waitForTimeout(500);
  await expect(page.locator('#dialog')).not.toBeVisible();
});

test('uses the same icon style everywhere', async () => {
  // No text characters standing in for icons.
  const glyphs = await page.evaluate(() =>
    [...document.querySelectorAll('button')]
      .map((b) => b.textContent!.trim())
      .filter((t) => /^[×✎‹›↻↑↓⤒⋯+]$/.test(t)),
  );
  expect(glyphs).toEqual([]);
  for (const id of [
    '#settings',
    '#new-local',
    '#new-web',
    '#layout',
    '#add-session',
    '#add-group',
    '#add-vpn',
  ]) {
    await expect(page.locator(`${id} svg`)).toHaveCount(1);
  }
});
