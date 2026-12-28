import type { MobaApi } from '../shared/api';
import { INSTALL_MARKER } from '../shared/install';

declare global {
  interface Window {
    moba: MobaApi;
  }
}

export const moba = window.moba;
export const $ = <T extends HTMLElement>(sel: string): T => document.querySelector<T>(sel)!;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & Record<string, unknown> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('data-') || k.startsWith('aria-')) el.setAttribute(k, String(v));
    else (el as unknown as Record<string, unknown>)[k] = v;
  }
  el.append(...children);
  return el;
}

export function toast(message: string, error = false): void {
  const el = $('#toast');
  el.textContent = message;
  el.className = `show${error ? ' error' : ''}`;
  clearTimeout(Number(el.dataset.timer));
  el.dataset.timer = String(setTimeout(() => (el.className = ''), error ? 6000 : 2500));
}

export const errorText = (err: unknown): string =>
  String((err as Error)?.message ?? err)
    .replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
    .replace(INSTALL_MARKER, '');

/** Runs fn; errors become a toast. A missing tool offers to install it, then runs fn again. */
export async function guard(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (await offerInstall(err)) return guard(fn);
    toast(errorText(err), true);
  }
}

/**
 * When err says a tool is missing, asks whether to install its packages (with the admin
 * password) and does so. Resolves true once they are installed.
 */
export function offerInstall(err: unknown): Promise<boolean> {
  const feature = INSTALL_MARKER.exec(String((err as Error)?.message ?? err))?.[1];
  if (!feature) return Promise.resolve(false);
  // One dialog per feature: the failed action and the VPN status may both ask.
  let offer = offers.get(feature);
  if (!offer) {
    offer = showInstall(feature, err).finally(() => offers.delete(feature));
    offers.set(feature, offer);
  }
  return offer;
}

const offers = new Map<string, Promise<boolean>>();

async function showInstall(feature: string, err: unknown): Promise<boolean> {
  const plan = await moba.installPlan(feature);
  // Its own dialog: the error may come from a form that is still open in #dialog.
  const dlg = h('dialog', { className: 'install' });
  const error = h('p', { className: 'error' });
  const cancel = h('button', { type: 'button', textContent: plan.command ? 'Cancel' : 'Close' });
  const go = h('button', { className: 'primary', textContent: 'Install' });
  const form = h(
    'form',
    { method: 'dialog' },
    h('h2', { textContent: `Install ${plan.name}?` }),
    h('p', { textContent: errorText(err) }),
    ...(plan.command
      ? [
          h('p', {
            className: 'muted',
            textContent: 'MobaLinux will run, after asking for your admin password:',
          }),
          h('code', { className: 'command', textContent: plan.command }),
        ]
      : [h('p', { className: 'warn', textContent: plan.manual ?? '' })]),
    error,
    h('div', { className: 'buttons' }, cancel, ...(plan.command ? [go] : [])),
  );
  dlg.append(form);
  document.body.append(dlg);
  return new Promise((resolve) => {
    let installed = false;
    cancel.onclick = () => dlg.close();
    form.onsubmit = async (e) => {
      e.preventDefault();
      go.disabled = cancel.disabled = true;
      go.textContent = 'Installing…';
      error.textContent = '';
      try {
        await moba.installPackages(feature);
        installed = true;
        toast(`${plan.name}: installed`);
        dlg.close();
      } catch (e2) {
        error.textContent = errorText(e2);
        go.textContent = 'Try again';
        go.disabled = cancel.disabled = false;
      }
    };
    dlg.addEventListener(
      'close',
      () => {
        dlg.remove();
        resolve(installed);
      },
      { once: true },
    );
    dlg.showModal();
  });
}

/** Single-line text prompt (window.prompt is not available in Electron). */
export function ask(title: string, value = ''): Promise<string | null> {
  const dlg = $<HTMLDialogElement>('#dialog');
  const input = h('input', { name: 'value', value, spellcheck: false });
  const cancel = h('button', { type: 'button', textContent: 'Cancel' });
  const form = h(
    'form',
    { method: 'dialog' },
    h('h2', { textContent: title }),
    h('label', {}, input),
    h(
      'div',
      { className: 'buttons' },
      cancel,
      h('button', { className: 'primary', textContent: 'OK' }),
    ),
  );
  dlg.replaceChildren(form);
  return new Promise((resolve) => {
    let result: string | null = null;
    cancel.onclick = () => dlg.close();
    form.onsubmit = (e) => {
      e.preventDefault();
      result = input.value.trim() || null;
      dlg.close();
    };
    dlg.addEventListener('close', () => resolve(result), { once: true });
    dlg.showModal();
    input.select();
  });
}

export type MenuItem =
  { label: string; action: () => void; danger?: boolean; hint?: string } | 'separator';

let openMenu: HTMLElement | undefined;

export function closeMenu(): void {
  openMenu?.remove();
  openMenu = undefined;
}

/** Shows a context menu at the given point, kept inside the window. */
export function showMenu(x: number, y: number, items: MenuItem[]): HTMLElement {
  closeMenu();
  const buttons: HTMLButtonElement[] = [];
  const menu = h(
    'div',
    { className: 'menu', role: 'menu' },
    ...items.map((item) => {
      if (item === 'separator') return h('hr');
      const b = h(
        'button',
        { type: 'button', role: 'menuitem', className: item.danger ? 'danger' : '' },
        h('span', { textContent: item.label }),
        ...(item.hint ? [h('span', { className: 'hint', textContent: item.hint })] : []),
      );
      b.onclick = () => {
        closeMenu();
        item.action();
      };
      buttons.push(b);
      return b;
    }),
  );
  document.body.append(menu);
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`;
  menu.onkeydown = (e) => {
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') buttons[(i + 1) % buttons.length]?.focus();
    else if (e.key === 'ArrowUp') buttons[(i - 1 + buttons.length) % buttons.length]?.focus();
    else if (e.key === 'Escape') closeMenu();
    else return;
    e.preventDefault();
  };
  buttons[0]?.focus();
  openMenu = menu;
  return menu;
}

addEventListener('pointerdown', (e) => {
  if (openMenu && !openMenu.contains(e.target as Node)) closeMenu();
});
addEventListener('blur', closeMenu);
addEventListener('resize', closeMenu);
