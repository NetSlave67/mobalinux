// The Passwords dialog (master password, viewing and changing saved passwords) and the
// export and import of sessions.
import type { PasswordStatus } from '../shared/api';
import type { Session } from '../shared/types';
import { $, errorText, h, moba, toast } from './dom';
import { passwordPrompt } from './prompts';

const MIN = 8;

function form(title: string, ...body: Node[]): { dlg: HTMLDialogElement; form: HTMLFormElement } {
  const dlg = $<HTMLDialogElement>('#dialog');
  const f = h(
    'form',
    { method: 'dialog', className: 'prompt' },
    h('h2', { textContent: title }),
    ...body,
  );
  dlg.replaceChildren(f);
  if (!dlg.open) dlg.showModal();
  return { dlg, form: f };
}

const secret = (name: string, autocomplete: AutoFill = 'new-password'): HTMLInputElement =>
  h('input', { name, type: 'password', autocomplete, required: true });

const button = (text: string, onClick: () => void, className = ''): HTMLButtonElement => {
  const b = h('button', { type: 'button', textContent: text, className });
  b.onclick = onClick;
  return b;
};

/** Checks a new password and its repeat; returns the problem, if any. */
function newPasswordProblem(a: HTMLInputElement, b: HTMLInputElement): string {
  if ([...a.value].length < MIN) return `Use at least ${MIN} characters.`;
  if (a.value !== b.value) return 'The two passwords are different.';
  return '';
}

export async function openPasswords(): Promise<void> {
  const status = await moba.passwordStatus();
  if (status.master) unlockToView(status);
  else offerMaster(status);
}

/** On first start: offer a master password before any password is saved. */
export async function askMasterOnFirstRun(): Promise<void> {
  const status = await moba.passwordStatus();
  if (status.firstRun) offerMaster(status, true);
}

function offerMaster(status: PasswordStatus, firstRun = false): void {
  const pw = secret('master');
  const again = secret('again');
  const error = h('p', { className: 'error' });
  const intro = firstRun
    ? 'MobaLinux can protect the passwords you save for sessions with a master password. ' +
      'They are then kept in an encrypted vault, and MobaLinux asks for the master password ' +
      'once each time it starts. You can also set one later in the menu under Passwords.'
    : `${status.saved} saved password${status.saved === 1 ? ' is' : 's are'} kept in your desktop keyring. ` +
      'Set a master password to keep them in an encrypted vault instead. MobaLinux then asks for it ' +
      'once each time it starts, and it is needed to view passwords here or export them.';
  const skip = firstRun
    ? button('Use the desktop keyring', async () => {
        await moba.markAskedMaster();
        dlg.close();
      })
    : button('Close', () => dlg.close());
  const { dlg, form: f } = form(
    firstRun ? 'Protect your passwords' : 'Passwords',
    h('p', { textContent: intro }),
    h('p', {
      className: 'warn',
      textContent:
        'There is no way to recover a forgotten master password, or the passwords it protects.',
    }),
    h('label', {}, 'Master password', pw),
    h('label', {}, 'Repeat it', again),
    error,
    h(
      'div',
      { className: 'buttons' },
      skip,
      h('button', { className: 'primary', textContent: 'Set master password' }),
    ),
  );
  f.onsubmit = async (e) => {
    e.preventDefault();
    error.textContent = newPasswordProblem(pw, again);
    if (error.textContent) return;
    try {
      await moba.enableMaster(pw.value);
      toast('Master password set');
      dlg.close();
    } catch (err) {
      error.textContent = errorText(err);
    }
  };
  pw.focus();
}

/** Asks for the master password again before showing anything, even when unlocked. */
function unlockToView(status: PasswordStatus): void {
  const pw = secret('master', 'current-password');
  const error = h('p', { className: 'error' });
  const { dlg, form: f } = form(
    'Passwords',
    h('p', {
      textContent: `${status.saved} saved password${status.saved === 1 ? '' : 's'}, protected by your master password.`,
    }),
    h('label', {}, 'Master password', pw),
    error,
    h(
      'div',
      { className: 'buttons' },
      button('Close', () => dlg.close()),
      h('button', { className: 'primary', textContent: 'Show passwords' }),
    ),
  );
  f.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const list = await moba.revealPasswords(pw.value);
      await showList(pw.value, list);
    } catch (err) {
      error.textContent = errorText(err).replace(/^Error: /, '');
      pw.select();
    }
  };
  pw.focus();
}

async function showList(
  master: string,
  list: { sessionId: string; password: string }[],
): Promise<void> {
  const { sessions, groups } = await moba.config();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  const where = (s: Session): string =>
    [
      s.groupId && groupName.get(s.groupId),
      `${s.username ? `${s.username}@` : ''}${s.host ?? s.url ?? ''}`,
    ]
      .filter(Boolean)
      .join(' · ');

  const rows = list
    .filter((x) => byId.has(x.sessionId))
    .sort((a, b) => byId.get(a.sessionId)!.name.localeCompare(byId.get(b.sessionId)!.name))
    .map(({ sessionId, password }) => {
      const s = byId.get(sessionId)!;
      const value = h('code', { className: 'secret', textContent: '••••••••' });
      let shown = false;
      const toggle = button('Show', () => {
        shown = !shown;
        value.textContent = shown ? password : '••••••••';
        toggle.textContent = shown ? 'Hide' : 'Show';
      });
      const copy = button('Copy', () => {
        void navigator.clipboard
          .writeText(password)
          .then(() => toast(`Copied the password for ${s.name}`));
      });
      const change = button('Change', async () => {
        const next = await passwordPrompt(`New password for ${s.name}`, where(s), false, 'Save');
        if (!next) return;
        await moba.setPassword(sessionId, next);
        toast(`Password for ${s.name} changed`);
        await showList(master, await moba.revealPasswords(master));
      });
      const remove = button(
        'Remove',
        async () => {
          if (
            !confirm(
              `Remove the saved password for ${s.name}? You will be asked for it when connecting.`,
            )
          )
            return;
          await moba.setPassword(sessionId, null);
          await showList(master, await moba.revealPasswords(master));
        },
        'danger',
      );
      return h(
        'div',
        { className: 'pw-row' },
        h('div', {}, h('strong', { textContent: s.name }), h('small', { textContent: where(s) })),
        value,
        h('div', { className: 'pw-actions' }, toggle, copy, change, remove),
      );
    });

  const { dlg } = form(
    'Saved passwords',
    rows.length
      ? h('div', { className: 'pw-list' }, ...rows)
      : h('p', { textContent: 'No saved passwords yet. Add one when editing a session.' }),
    h('hr'),
    h(
      'div',
      { className: 'buttons spread' },
      button('Change master password', () => changeMaster()),
      button('Remove master password', () => void removeMaster(master)),
      h('span', { className: 'grow' }),
      button('Lock now', async () => {
        await moba.lockPasswords();
        toast('Saved passwords locked');
        dlg.close();
      }),
      button('Close', () => dlg.close()),
    ),
  );
  dlg.classList.add('wide');
  dlg.addEventListener('close', () => dlg.classList.remove('wide'), { once: true });
}

function changeMaster(): void {
  const current = secret('current', 'current-password');
  const next = secret('next');
  const again = secret('again');
  const error = h('p', { className: 'error' });
  const { dlg, form: f } = form(
    'Change master password',
    h('label', {}, 'Current master password', current),
    h('label', {}, 'New master password', next),
    h('label', {}, 'Repeat the new one', again),
    error,
    h(
      'div',
      { className: 'buttons' },
      button('Cancel', () => dlg.close()),
      h('button', { className: 'primary', textContent: 'Change' }),
    ),
  );
  f.onsubmit = async (e) => {
    e.preventDefault();
    error.textContent = newPasswordProblem(next, again);
    if (error.textContent) return;
    try {
      await moba.changeMaster(current.value, next.value);
      toast('Master password changed');
      dlg.close();
    } catch (err) {
      error.textContent = errorText(err).replace(/^Error: /, '');
    }
  };
  current.focus();
}

async function removeMaster(master: string): Promise<void> {
  if (
    !confirm(
      'Remove the master password? Your saved passwords move back into the desktop keyring, ' +
        'protected by your login instead.',
    )
  ) {
    return;
  }
  try {
    await moba.disableMaster(master);
    toast('Master password removed; passwords are in the desktop keyring');
    $<HTMLDialogElement>('#dialog').close();
  } catch (err) {
    toast(errorText(err), true);
  }
}

export async function openExport(): Promise<void> {
  const status = await moba.passwordStatus();
  const include = h('input', { type: 'checkbox', name: 'passwords' });
  const pw = secret('exportPassword');
  const again = secret('again');
  const master = secret('master', 'current-password');
  const extra = h(
    'div',
    { className: 'export-secret', hidden: true },
    h('p', {
      textContent:
        'The file will be encrypted with this password. You need it to import the file, and it can’t be recovered.',
    }),
    h('label', {}, 'Export password', pw),
    h('label', {}, 'Repeat it', again),
    ...(status.master ? [h('label', {}, 'Your master password', master)] : []),
  );
  const sync = (): void => {
    extra.hidden = !include.checked;
    for (const input of [pw, again, master]) input.required = include.checked;
  };
  include.onchange = sync;
  sync();
  const error = h('p', { className: 'error' });
  const { dlg, form: f } = form(
    'Export sessions',
    h('p', {
      textContent:
        'Saves all groups and sessions to a file, to back them up or move them to another computer. ' +
        'VPN profiles and key files are not included.',
    }),
    h('label', { className: 'check' }, include, `Include saved passwords (${status.saved})`),
    extra,
    error,
    h(
      'div',
      { className: 'buttons' },
      button('Cancel', () => dlg.close()),
      h('button', { className: 'primary', textContent: 'Export…' }),
    ),
  );
  f.onsubmit = async (e) => {
    e.preventDefault();
    error.textContent = include.checked ? newPasswordProblem(pw, again) : '';
    if (error.textContent) return;
    try {
      const res = await moba.exportSessions({
        passwords: include.checked,
        exportPassword: include.checked ? pw.value : undefined,
        master: status.master && include.checked ? master.value : undefined,
      });
      if (!res) return;
      dlg.close();
      toast(
        `Exported ${res.sessions} session${res.sessions === 1 ? '' : 's'}` +
          `${include.checked ? ` and ${res.passwords} password${res.passwords === 1 ? '' : 's'}` : ''} to ${res.file}`,
      );
    } catch (err) {
      error.textContent = errorText(err).replace(/^Error: /, '');
    }
  };
}

export async function importSessions(done: () => Promise<void>): Promise<void> {
  try {
    const res = await moba.importSessions();
    if (!res) return;
    await done();
    const skipped = res.skipped.length ? `; skipped ${res.skipped.join(', ')}` : '';
    toast(
      `Imported ${res.sessions} session${res.sessions === 1 ? '' : 's'}, ${res.groups} group${res.groups === 1 ? '' : 's'}` +
        `${res.passwords ? ` and ${res.passwords} password${res.passwords === 1 ? '' : 's'}` : ''}${skipped}`,
      res.skipped.length > 0,
    );
  } catch (err) {
    toast(errorText(err), true);
  }
}
