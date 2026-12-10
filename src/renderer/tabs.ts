import { $, h } from './dom';

export interface Tab {
  el: HTMLElement;
  view: HTMLElement;
  onShow?: () => void;
  onClose?: () => void;
  /** Return false to keep the tab open (e.g. unsaved changes). */
  canClose?: () => boolean;
}

export const tabs: Tab[] = [];

export function activate(tab: Tab): void {
  for (const t of tabs) {
    t.el.classList.toggle('active', t === tab);
    t.view.classList.toggle('active', t === tab);
  }
  tab.onShow?.();
}

export function addTab(
  title: string,
  view: HTMLElement,
  hooks: Pick<Tab, 'onShow' | 'onClose' | 'canClose'> = {},
): Tab {
  const close = h('button', { className: 'icon', textContent: '×', title: 'Close' });
  const label = h('span', { textContent: title });
  const el = h('div', { className: 'tab', role: 'tab' }, label, close);
  const tab: Tab = { el, view: h('div', { className: 'view' }, view), ...hooks };
  el.onclick = () => activate(tab);
  el.onauxclick = (e) => e.button === 1 && closeTab(tab);
  close.onclick = (e) => (e.stopPropagation(), closeTab(tab));
  tabs.push(tab);
  $('#tabs').append(el);
  $('#views').append(tab.view);
  $('#empty').hidden = true;
  activate(tab);
  return tab;
}

export function setTabTitle(tab: Tab, title: string): void {
  tab.el.querySelector('span')!.textContent = title;
}

export function closeTab(tab: Tab): void {
  const i = tabs.indexOf(tab);
  if (i === -1 || tab.canClose?.() === false) return;
  tabs.splice(i, 1);
  tab.onClose?.();
  tab.el.remove();
  tab.view.remove();
  const next = tabs[Math.min(i, tabs.length - 1)];
  if (next) activate(next);
  else $('#empty').hidden = false;
}
