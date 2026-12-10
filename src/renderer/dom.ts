import type { MobaApi } from '../shared/api';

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
  String((err as Error)?.message ?? err).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    '',
  );

export async function guard(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    toast(errorText(err), true);
  }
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
