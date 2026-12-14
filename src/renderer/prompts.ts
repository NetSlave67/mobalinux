// Questions the main process asks while browsing: untrusted certificates and HTTP logins.
import type { PromptRequest } from '../shared/api';
import { $, h, moba } from './dom';

const queue: (() => Promise<void>)[] = [];
let busy = false;

/** One dialog at a time: several tabs can ask at once. */
function enqueue(job: () => Promise<void>): void {
  queue.push(job);
  if (busy) return;
  busy = true;
  void (async () => {
    while (queue.length) await queue.shift()!();
    busy = false;
  })();
}

function dialog(title: string, body: Node[], confirm: string, danger = false) {
  const dlg = $<HTMLDialogElement>('#prompt');
  const cancel = h('button', { type: 'button', textContent: 'Cancel' });
  const ok = h('button', {
    className: danger ? 'primary danger' : 'primary',
    textContent: confirm,
  });
  const form = h(
    'form',
    { method: 'dialog', className: 'prompt' },
    h('h2', { textContent: title }),
    ...body,
    h('div', { className: 'buttons' }, cancel, ok),
  );
  dlg.replaceChildren(form);
  return { dlg, form, cancel };
}

function ask<T>(
  build: () => {
    dlg: HTMLDialogElement;
    form: HTMLFormElement;
    cancel: HTMLButtonElement;
    value: () => T;
  },
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const { dlg, form, cancel, value } = build();
    let result: T | undefined;
    cancel.onclick = () => dlg.close();
    form.onsubmit = (e) => {
      e.preventDefault();
      result = value();
      dlg.close();
    };
    dlg.addEventListener('close', () => resolve(result), { once: true });
    dlg.showModal();
    form.querySelector<HTMLElement>('input, button.primary')?.focus();
  });
}

const row = (k: string, v: string) =>
  h('div', { className: 'kv' }, h('span', { textContent: k }), h('code', { textContent: v }));

function certPrompt(r: Extract<PromptRequest, { kind: 'cert' }>): Promise<boolean | undefined> {
  return ask(() => {
    const parts = dialog(
      r.changed ? 'Certificate changed' : 'Untrusted certificate',
      [
        h('p', {
          className: r.changed ? 'error' : '',
          textContent: r.changed
            ? `${r.host} now presents a different certificate than the one you trusted. This is expected after a renewal or reset, but it can also mean someone is intercepting the connection.`
            : `${r.host} uses a certificate this computer does not trust (${r.error.replace(/^net::/, '')}). That is normal for routers, firewalls and other devices with self-signed certificates.`,
        }),
        row('Issued to', r.subject || '—'),
        row('Issued by', r.issuer || '—'),
        row('Expires', r.validUntil ? new Date(r.validUntil).toLocaleDateString() : '—'),
        row('Fingerprint', r.fingerprint),
      ],
      'Trust and continue',
      r.changed,
    );
    return { ...parts, value: () => true };
  });
}

function loginPrompt(r: Extract<PromptRequest, { kind: 'login' }>) {
  return ask(() => {
    const username = h('input', { name: 'username', autocomplete: 'off', spellcheck: false });
    const password = h('input', { name: 'password', type: 'password' });
    const parts = dialog(
      'Sign in',
      [
        h('p', { textContent: `${r.host} asks for a login${r.realm ? ` (“${r.realm}”)` : ''}.` }),
        h('label', {}, 'Username', username),
        h('label', {}, 'Password', password),
      ],
      'Sign in',
    );
    return { ...parts, value: () => ({ username: username.value, password: password.value }) };
  });
}

/** One password field: the master password, or an import file's export password. */
export function passwordPrompt(
  title: string,
  text: string,
  retry: boolean,
  confirm: string,
): Promise<string | undefined> {
  return ask(() => {
    const password = h('input', {
      name: 'password',
      type: 'password',
      autocomplete: 'off',
      required: true,
    });
    const parts = dialog(
      title,
      [
        h('p', { textContent: text }),
        ...(retry
          ? [h('p', { className: 'error', textContent: 'Wrong password, try again.' })]
          : []),
        h('label', {}, 'Password', password),
      ],
      confirm,
    );
    return { ...parts, value: () => password.value };
  });
}

function answerFor(request: PromptRequest): Promise<unknown> {
  switch (request.kind) {
    case 'cert':
      return certPrompt(request);
    case 'login':
      return loginPrompt(request);
    case 'unlock':
      return passwordPrompt(
        'Unlock saved passwords',
        'Your saved passwords are protected by a master password.',
        request.retry,
        'Unlock',
      );
    case 'exportPassword':
      return passwordPrompt(
        'Encrypted export',
        'This file is encrypted. Enter the password that was chosen when it was exported.',
        request.retry,
        'Import',
      );
  }
}

export function listenForPrompts(): void {
  moba.onPrompt((id, request) =>
    enqueue(async () => moba.answerPrompt(id, await answerFor(request))),
  );
}
