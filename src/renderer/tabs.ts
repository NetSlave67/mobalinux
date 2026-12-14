// Tabs, shown one at a time or several side by side. In a split layout each pane shows one
// tab; clicking a tab puts it in the focused pane (or focuses the pane already showing it).
import { $, h, showMenu, type MenuItem } from './dom';
import { icon } from './icons';

export interface Tab {
  el: HTMLElement;
  view: HTMLElement;
  onShow?: () => void;
  onClose?: () => void;
  /** Return false to keep the tab open (e.g. unsaved changes). */
  canClose?: () => boolean;
}

export type Layout = 'single' | 'columns' | 'rows' | 'grid';

export const LAYOUTS: { id: Layout; label: string; panes: number }[] = [
  { id: 'single', label: 'One at a time', panes: 1 },
  { id: 'columns', label: 'Side by side', panes: 2 },
  { id: 'rows', label: 'Stacked', panes: 2 },
  { id: 'grid', label: 'Grid of four', panes: 4 },
];

const LAYOUT_KEY = 'moba.layout';

export const tabs: Tab[] = [];
let layout: Layout = LAYOUTS.some((l) => l.id === localStorage.getItem(LAYOUT_KEY))
  ? (localStorage.getItem(LAYOUT_KEY) as Layout)
  : 'single';
/** What each pane shows; a slot is empty when there are fewer tabs than panes. */
const paneCount = (): number => LAYOUTS.find((l) => l.id === layout)!.panes;
let panes: (Tab | undefined)[] = Array.from({ length: paneCount() }, () => undefined);
let focused = 0;

export function currentLayout(): Layout {
  return layout;
}

export function setLayout(next: Layout): void {
  const current = panes[focused];
  layout = next;
  localStorage.setItem(LAYOUT_KEY, next);
  const shown = panes.filter((t): t is Tab => !!t);
  // The focused tab stays visible whatever the new layout's size.
  if (current) {
    shown.splice(shown.indexOf(current), 1);
    shown.unshift(current);
  }
  panes = Array.from({ length: paneCount() }, (_, i) => shown[i]);
  focused = 0;
  render();
  current?.onShow?.();
}

export function activate(tab: Tab): void {
  const at = panes.indexOf(tab);
  if (at >= 0) focused = at;
  else panes[focused] = tab;
  render();
  tab.onShow?.();
}

/** Puts a tab next to the current one, splitting the view if it isn't already. */
export function showBeside(tab: Tab, direction: 'columns' | 'rows'): void {
  if (layout === 'single') setLayout(direction);
  const free = panes.findIndex((t, i) => i !== focused && (!t || t === tab));
  focused = free >= 0 ? free : (focused + 1) % panes.length;
  activate(tab);
}

/** Fills empty panes with tabs not shown yet, and lays the visible ones out. */
function render(): void {
  for (let i = 0; i < panes.length; i++) {
    if (panes[i] && !tabs.includes(panes[i]!)) panes[i] = undefined;
    panes[i] ??= tabs.find((t) => !panes.includes(t));
  }
  if (!panes[focused]) focused = Math.max(0, panes.findIndex(Boolean));
  const visible = panes.filter((t): t is Tab => !!t);
  const n = visible.length;
  const views = $('#views');
  views.classList.toggle('split', n > 1);
  views.style.gridTemplateColumns =
    n < 2 || layout === 'rows' ? '' : `repeat(${layout === 'grid' ? 2 : n}, minmax(0, 1fr))`;
  views.style.gridTemplateRows =
    n < 2 || layout === 'columns'
      ? ''
      : `repeat(${layout === 'grid' ? Math.ceil(n / 2) : n}, minmax(0, 1fr))`;
  for (const t of tabs) {
    const slot = visible.indexOf(t);
    const isFocused = t === panes[focused];
    t.el.classList.toggle('active', isFocused);
    t.el.classList.toggle('shown', slot >= 0 && !isFocused);
    t.view.classList.toggle('active', isFocused);
    t.view.classList.toggle('shown', slot >= 0);
    t.view.style.order = String(slot);
    // Three tabs in a grid: the last one takes the whole bottom row.
    t.view.style.gridColumn = layout === 'grid' && n === 3 && slot === 2 ? 'span 2' : '';
  }
  $('#empty').hidden = n > 0;
}

function tabMenu(tab: Tab): MenuItem[] {
  const others = tabs.length > 1;
  return [
    ...(others
      ? [
          { label: 'Show side by side', action: () => showBeside(tab, 'columns') },
          { label: 'Show stacked', action: () => showBeside(tab, 'rows') },
          'separator' as const,
        ]
      : []),
    { label: 'Close', action: () => closeTab(tab), hint: 'Middle-click' },
  ];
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
  el.oncontextmenu = (e) => (e.preventDefault(), showMenu(e.clientX, e.clientY, tabMenu(tab)));
  close.onclick = (e) => (e.stopPropagation(), closeTab(tab));
  // Clicking into a pane (or tabbing into it) makes it the focused one.
  const focusPane = (): void => {
    const at = panes.indexOf(tab);
    if (at < 0 || at === focused) return;
    focused = at;
    render();
  };
  tab.view.addEventListener('pointerdown', focusPane, true);
  tab.view.addEventListener('focusin', focusPane);
  tabs.push(tab);
  $('#tabs').append(el);
  $('#views').append(tab.view);
  // A new tab takes a free pane if there is one, rather than covering the current tab.
  const free = panes.indexOf(undefined);
  if (free >= 0) focused = free;
  activate(tab);
  return tab;
}

export function setTabTitle(tab: Tab, title: string): void {
  tab.el.querySelector('span')!.textContent = title;
}

export function closeTab(tab: Tab): void {
  const i = tabs.indexOf(tab);
  if (i === -1 || tab.canClose?.() === false) return;
  const wasFocused = panes[focused] === tab;
  tabs.splice(i, 1);
  tab.onClose?.();
  tab.el.remove();
  tab.view.remove();
  const at = panes.indexOf(tab);
  if (at >= 0) panes[at] = undefined;
  // In one-at-a-time view the neighbour tab takes its place, as before.
  if (layout === 'single') panes[0] = tabs[Math.min(i, tabs.length - 1)];
  render();
  if (wasFocused) panes[focused]?.onShow?.();
}

/** The layout button at the end of the tab bar. */
export function initLayoutButton(button: HTMLButtonElement): void {
  const update = (): void => {
    button.replaceChildren(icon(`layout-${layout}`, 16));
    button.title = `Layout: ${LAYOUTS.find((l) => l.id === layout)!.label}`;
  };
  button.onclick = () => {
    const r = button.getBoundingClientRect();
    const menu = showMenu(
      r.right - 180,
      r.bottom + 2,
      LAYOUTS.map((l) => ({
        label: l.label,
        hint: l.id === layout ? '✓' : '',
        action: () => (setLayout(l.id), update()),
      })),
    );
    menu.style.minWidth = '180px';
  };
  update();
}
