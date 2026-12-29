import { createStatsBar, type StatsBar } from './stats-bar';
import { askMasterOnFirstRun, importSessions, openExport, openPasswords } from './passwords';
import '@xterm/xterm/css/xterm.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { Config, Session, VpnProfile, VpnStatus } from '../shared/types';
import { DEFAULT_PORTS } from '../shared/types';
import { addressToUrl } from '../shared/address';
import { $, errorText, guard, h, moba, offerInstall, showMenu, toast } from './dom';
import { addTab, initLayoutButton, setTabTitle, tabs } from './tabs';
import { createFilePanel } from './files';
import { listenForPrompts } from './prompts';
import { onAppearance, terminalTheme } from './appearance';
import { icon, PROTOCOL_LABELS, iconButton, labelled, type IconName } from './icons';
import { loadSettings, openSettings, settings } from './settings';

let config: Config = { groups: [], sessions: [], vpns: [] };
const vpnState = new Map<string, VpnStatus>();

/* ---------- Forms ---------- */

interface Field {
  name: string;
  label: string;
  type?: 'text' | 'number' | 'password' | 'select' | 'file';
  options?: [string, string][];
  /** Only shown when the protocol field has one of these values, or each named field has. */
  when?: string[] | Record<string, string[]>;
  placeholder?: string;
  half?: boolean;
}

type Values = Record<string, string>;

function form(
  title: string,
  fields: Field[],
  values: Values,
  submit: (v: Values) => Promise<void>,
): void {
  const dlg = $<HTMLDialogElement>('#dialog');
  const error = h('p', { className: 'error' });
  const inputs = new Map<string, HTMLInputElement | HTMLSelectElement>();

  const labels = fields.map((f) => {
    let input: HTMLInputElement | HTMLSelectElement;
    let control: HTMLElement;
    if (f.type === 'select') {
      input = h(
        'select',
        { name: f.name },
        ...(f.options ?? []).map(([v, t]) => h('option', { value: v }, t)),
      );
      control = input;
    } else {
      input = h('input', {
        name: f.name,
        type: f.type === 'file' ? 'text' : (f.type ?? 'text'),
        placeholder: f.placeholder ?? '',
      });
      control = input;
      if (f.type === 'file') {
        const browse = h('button', { type: 'button', textContent: 'Browse' });
        browse.onclick = async () => {
          const path = await moba.pickFile(f.label);
          if (path) input.value = path;
        };
        control = h('div', { className: 'file' }, input, browse);
      }
    }
    input.value = values[f.name] ?? input.value;
    inputs.set(f.name, input);
    return h(
      'label',
      {
        'data-when': f.when
          ? JSON.stringify(Array.isArray(f.when) ? { protocol: f.when } : f.when)
          : '',
        className: f.half ? 'half' : '',
      },
      f.label,
      control,
    );
  });

  const sync = (): void => {
    for (const l of labels) {
      const when = l.dataset.when ? (JSON.parse(l.dataset.when) as Record<string, string[]>) : {};
      const shown = Object.entries(when).every(([name, allowed]) => {
        const input = inputs.get(name);
        return !input || allowed.includes(input.value);
      });
      l.classList.toggle('hidden', !shown);
    }
  };
  for (const input of inputs.values()) {
    if (input instanceof HTMLSelectElement) input.addEventListener('change', sync);
  }
  sync();

  const cancel = h('button', { type: 'button', textContent: 'Cancel' });
  cancel.onclick = () => dlg.close();
  const el = h(
    'form',
    { method: 'dialog' },
    h('h2', { textContent: title }),
    ...labels,
    error,
    h(
      'div',
      { className: 'buttons' },
      cancel,
      h('button', { className: 'primary', textContent: 'Save' }),
    ),
  );
  el.onsubmit = async (e) => {
    e.preventDefault();
    const out: Values = {};
    for (const [name, input] of inputs) {
      if (!input.closest('label')?.classList.contains('hidden')) out[name] = input.value.trim();
    }
    try {
      await submit(out);
      dlg.close();
      await refresh();
    } catch (err) {
      error.textContent = errorText(err);
      // Installed what was missing: save again.
      if (await offerInstall(err)) el.requestSubmit();
    }
  };
  dlg.replaceChildren(el);
  dlg.showModal();
  inputs.values().next().value?.focus();
}

const opt = (v?: string): string | undefined => v || undefined;
const vpnOptions = (none: string): [string, string][] => [
  ['', none],
  ...config.vpns.map((v): [string, string] => [v.id, v.name]),
];

function editGroup(id?: string): void {
  const g = config.groups.find((x) => x.id === id);
  form(
    g ? 'Edit group' : 'New group',
    [
      { name: 'name', label: 'Name' },
      {
        name: 'vpnId',
        label: 'Route through VPN',
        type: 'select',
        options: vpnOptions('Direct (no VPN)'),
      },
    ],
    { name: g?.name ?? '', vpnId: g?.vpnId ?? '' },
    async (v) => void (await moba.saveGroup({ id: g?.id, name: v.name, vpnId: opt(v.vpnId) })),
  );
}

function editSession(id?: string, groupId?: string): void {
  const s = config.sessions.find((x) => x.id === id);
  const remote = ['ssh', 'telnet', 'rdp'];
  form(
    s ? 'Edit session' : 'New session',
    [
      { name: 'name', label: 'Name' },
      {
        name: 'protocol',
        label: 'Type',
        type: 'select',
        options: [
          ['ssh', 'SSH'],
          ['telnet', 'Telnet'],
          ['rdp', 'RDP'],
          ['web', 'Web'],
        ],
      },
      { name: 'host', label: 'Host', when: remote },
      {
        name: 'port',
        label: 'Port',
        type: 'number',
        when: remote,
        half: true,
        placeholder: 'default',
      },
      { name: 'username', label: 'Username', when: remote, half: true },
      {
        name: 'password',
        label: s?.hasPassword
          ? 'Password (saved; leave empty to keep, "-" to clear)'
          : 'Password (Telnet: typed at the login prompt for you)',
        type: 'password',
        when: remote,
      },
      {
        name: 'keyPath',
        label: 'Private key',
        type: 'file',
        when: ['ssh'],
        placeholder: '~/.ssh/id_ed25519',
      },
      { name: 'url', label: 'URL', when: ['web'], placeholder: 'https://' },
      {
        name: 'groupId',
        label: 'Group',
        half: true,
        type: 'select',
        options: [['', 'Ungrouped'], ...config.groups.map((g): [string, string] => [g.id, g.name])],
      },
      {
        name: 'vpnId',
        label: 'VPN',
        type: 'select',
        options: vpnOptions('Inherit from group'),
        half: true,
      },
    ],
    {
      name: s?.name ?? '',
      protocol: s?.protocol ?? 'ssh',
      host: s?.host ?? '',
      port: s?.port ? String(s.port) : '',
      username: s?.username ?? '',
      keyPath: s?.keyPath ?? '',
      url: s?.url ?? '',
      groupId: s?.groupId ?? groupId ?? '',
      vpnId: s?.vpnId ?? '',
    },
    async (v) => {
      const session = {
        id: s?.id,
        name: v.name,
        protocol: v.protocol as Session['protocol'],
        host: opt(v.host),
        port: v.port ? Number(v.port) : undefined,
        username: opt(v.username),
        keyPath: opt(v.keyPath),
        url: opt(v.url),
        groupId: opt(v.groupId),
        vpnId: opt(v.vpnId),
      };
      const password = v.password === '-' ? null : opt(v.password);
      await moba.saveSession(session, password);
    },
  );
}

function editVpn(id?: string): void {
  const v = config.vpns.find((x) => x.id === id);
  const l2tp = { kind: ['l2tp'] };
  /** "-" clears a saved secret, empty keeps it. */
  const secret = (value: string | undefined): string | null | undefined =>
    value === '-' ? null : opt(value);
  form(
    v ? 'Edit VPN' : 'New VPN',
    [
      { name: 'name', label: 'Name' },
      {
        name: 'kind',
        label: 'Type',
        type: 'select',
        options: [
          ['wireguard', 'WireGuard (.conf)'],
          ['openvpn', 'OpenVPN (.ovpn)'],
          ['l2tp', 'L2TP (asks for the admin password)'],
        ],
      },
      {
        name: 'configPath',
        label: 'Config file',
        type: 'file',
        when: { kind: ['wireguard', 'openvpn'] },
      },
      { name: 'server', label: 'Server', when: l2tp, placeholder: 'vpn.example.com' },
      {
        name: 'security',
        label: 'Security',
        type: 'select',
        when: l2tp,
        options: [
          ['ipsec', 'L2TP/IPsec with pre-shared key'],
          ['none', 'L2TP only (no encryption)'],
        ],
      },
      { name: 'username', label: 'Username', when: l2tp, half: true },
      {
        name: 'password',
        label: v?.hasPassword ? 'Password (saved; empty keeps it)' : 'Password',
        type: 'password',
        when: l2tp,
        half: true,
      },
      {
        name: 'psk',
        label: v?.hasPsk ? 'Pre-shared key (saved; empty keeps it)' : 'Pre-shared key',
        type: 'password',
        when: { kind: ['l2tp'], security: ['ipsec'] },
      },
      {
        name: 'routes',
        label: 'Through the VPN: only these networks (empty: all traffic)',
        placeholder: '10.0.0.0/8 192.168.50.0/24',
        when: { kind: ['l2tp', 'openvpn'] },
      },
    ],
    {
      name: v?.name ?? '',
      kind: v?.kind ?? 'wireguard',
      configPath: v?.configPath ?? '',
      server: v?.server ?? '',
      security: v && v.kind === 'l2tp' && !v.ipsec ? 'none' : 'ipsec',
      username: v?.username ?? '',
      routes: v?.routes?.join(' ') ?? '',
    },
    async (x) => {
      const kind = x.kind as VpnProfile['kind'];
      const routes = (x.routes ?? '').split(/[\s,]+/).filter(Boolean);
      // Offer to install what it needs now, rather than when it first connects.
      const offer = async (saved: VpnProfile): Promise<void> => {
        const missing = await moba.vpnCheck(saved.id);
        if (missing) setTimeout(() => void offerInstall(missing));
      };
      if (kind !== 'l2tp') {
        await offer(
          await moba.saveVpn({ id: v?.id, name: x.name, kind, configPath: x.configPath, routes }),
        );
        return;
      }
      const saved = await moba.saveVpn(
        {
          id: v?.id,
          name: x.name,
          kind,
          configPath: '',
          server: x.server,
          username: x.username,
          ipsec: x.security === 'ipsec',
          routes,
        },
        { password: secret(x.password), psk: secret(x.psk) },
      );
      await offer(saved);
    },
  );
}

function confirmDelete(what: string, fn: () => Promise<void>): void {
  if (confirm(`Delete ${what}?`)) void guard(async () => (await fn(), await refresh()));
}

/* ---------- Sidebar ---------- */

function actions(...buttons: [IconName, string, () => void][]): HTMLElement {
  return h(
    'span',
    { className: 'actions' },
    ...buttons.map(([name, title, fn]) =>
      iconButton(name, title, (e) => (e.stopPropagation(), fn())),
    ),
  );
}

function vpnName(id?: string): string | undefined {
  return config.vpns.find((v) => v.id === id)?.name;
}

/* Groups the user folded away, remembered across restarts. */
const UNGROUPED = '__ungrouped__';
const COLLAPSED_KEY = 'moba.collapsedGroups';
const collapsedGroups = new Set<string>(
  (() => {
    try {
      return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[];
    } catch {
      return [];
    }
  })(),
);

function setGroupCollapsed(ids: string[], collapse: boolean): void {
  for (const id of ids) {
    if (collapse) collapsedGroups.add(id);
    else collapsedGroups.delete(id);
  }
  localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedGroups]));
  renderTree();
}

/* Multi-select for batch delete: the Select button, Ctrl+click or Shift+click. */
let selecting = false;
const selected = new Set<string>();
let anchor: string | undefined;
/** Sessions in on-screen order, for Shift+click ranges. */
let visibleOrder: string[] = [];

function setSelecting(on: boolean): void {
  selecting = on;
  if (!on) selected.clear();
  renderTree();
}

function toggleSelected(ids: string[], on?: boolean): void {
  const add = on ?? ids.some((id) => !selected.has(id));
  for (const id of ids) {
    if (add) selected.add(id);
    else selected.delete(id);
  }
  selecting = true;
  renderTree();
}

function selectRange(to: string): void {
  const a = visibleOrder.indexOf(anchor ?? to);
  const b = visibleOrder.indexOf(to);
  if (a < 0 || b < 0) return toggleSelected([to]);
  toggleSelected(visibleOrder.slice(Math.min(a, b), Math.max(a, b) + 1), true);
}

function deleteSelected(): void {
  const doomed = config.sessions.filter((s) => selected.has(s.id));
  if (!doomed.length) return;
  const names = doomed.map((s) => `  ${s.name}`);
  const list =
    names.length > 12 ? [...names.slice(0, 10), `  …and ${names.length - 10} more`] : names;
  const what = doomed.length === 1 ? '1 session' : `${doomed.length} sessions`;
  if (!confirm(`Delete ${what}?\n\n${list.join('\n')}\n\nSaved passwords are removed too.`)) return;
  void guard(async () => {
    await moba.deleteSessions(doomed.map((s) => s.id));
    selected.clear();
    selecting = false;
    await refresh();
    toast(`Deleted ${what}`);
  });
}

function checkbox(state: boolean | 'some', onChange: () => void, label: string): HTMLInputElement {
  const box = h('input', { type: 'checkbox', className: 'pick', title: label });
  box.setAttribute('aria-label', label);
  box.checked = state === true;
  box.indeterminate = state === 'some';
  box.onclick = (e) => e.stopPropagation();
  box.onchange = onChange;
  return box;
}

function sessionRow(s: Session): HTMLElement {
  const label = PROTOCOL_LABELS[s.protocol];
  const proto = h('span', { className: `proto ${s.protocol}`, title: label });
  proto.append(icon(s.protocol));
  const row = h(
    'div',
    {
      className: `session row${selected.has(s.id) ? ' selected' : ''}`,
      tabIndex: 0,
      title: `${label} · ${s.host ?? s.url ?? ''}`,
      'data-session': s.id,
      'data-protocol': s.protocol,
    },
    ...(selecting
      ? [checkbox(selected.has(s.id), () => toggleSelected([s.id]), `Select ${s.name}`)]
      : []),
    proto,
    h('span', { className: 'name', textContent: s.name }),
    actions(
      ['edit', 'Edit', () => editSession(s.id)],
      ['trash', 'Delete', () => confirmDelete(s.name, () => moba.deleteSession(s.id))],
    ),
  );
  row.onclick = (e) => {
    if (e.shiftKey && selecting) selectRange(s.id);
    else if (e.ctrlKey || e.metaKey || selecting) toggleSelected([s.id]);
    else return;
    anchor = e.shiftKey ? anchor : s.id;
  };
  row.ondblclick = (e) => {
    if (!selecting && !e.ctrlKey && !e.shiftKey) void open(s);
  };
  row.onkeydown = (e) => {
    if (e.key === 'Enter' && !selecting) void open(s);
    if (e.key === ' ' && selecting) {
      e.preventDefault();
      toggleSelected([s.id]);
    }
  };
  return row;
}

function groupNode(
  id: string,
  title: string,
  sessions: Session[],
  forceOpen: boolean,
  buttons: [IconName, string, () => void][],
): HTMLElement {
  const open = forceOpen || !collapsedGroups.has(id);
  const ids = sessions.map((s) => s.id);
  const picked = ids.filter((x) => selected.has(x)).length;
  const chevron = h('span', { className: `chevron${open ? ' open' : ''}` });
  chevron.append(icon('chevron', 12));
  const head = h(
    'div',
    {
      className: 'row group-head',
      tabIndex: 0,
      title: open ? 'Click to collapse' : 'Click to expand',
      'aria-expanded': String(open),
    },
    chevron,
    ...(selecting && ids.length
      ? [
          checkbox(
            picked === ids.length ? true : picked ? 'some' : false,
            () => toggleSelected(ids, picked !== ids.length),
            `Select all in ${title}`,
          ),
        ]
      : []),
    h('span', { className: 'name', textContent: title }),
    h('span', { className: 'count', textContent: String(sessions.length) }),
    actions(...buttons),
  );
  const toggle = (): void => {
    if (!forceOpen) setGroupCollapsed([id], open);
  };
  head.onclick = toggle;
  head.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
    if (e.key === 'ArrowLeft' && open) toggle();
    if (e.key === 'ArrowRight' && !open) toggle();
  };
  if (open) visibleOrder.push(...ids);
  return h(
    'div',
    { className: `group${open ? '' : ' collapsed'}`, 'data-group': id },
    head,
    ...(open ? sessions.map(sessionRow) : []),
  );
}

function renderTree(): void {
  const q = $<HTMLInputElement>('#filter').value.toLowerCase();
  const match = (s: Session): boolean =>
    !q || [s.name, s.host, s.url].some((x) => x?.toLowerCase().includes(q));
  const groups = [...config.groups].sort((a, b) => a.name.localeCompare(b.name));
  const inGroup = (id?: string): Session[] =>
    config.sessions
      .filter((s) => s.groupId === id && match(s))
      .sort((a, b) => a.name.localeCompare(b.name));

  for (const id of [...selected])
    if (!config.sessions.some((s) => s.id === id)) selected.delete(id);
  visibleOrder = [];
  const nodes: HTMLElement[] = [];
  for (const g of groups) {
    const sessions = inGroup(g.id);
    if (q && !sessions.length) continue; // filtering: only groups with matches
    const vpn = vpnName(g.vpnId);
    nodes.push(
      groupNode(g.id, g.name + (vpn ? ` · ${vpn}` : ''), sessions, !!q, [
        ['plus', 'Add session', () => editSession(undefined, g.id)],
        ['edit', 'Edit', () => editGroup(g.id)],
        ['trash', 'Delete', () => confirmDelete(`group ${g.name}`, () => moba.deleteGroup(g.id))],
      ]),
    );
  }
  const loose = inGroup(undefined);
  if (loose.length) nodes.push(groupNode(UNGROUPED, 'Ungrouped', loose, !!q, []));
  $('#tree').replaceChildren(...nodes);
  renderTreeBar();
}

function renderTreeBar(): void {
  const allGroups = [...config.groups.map((g) => g.id), UNGROUPED];
  const anyOpen = allGroups.some((id) => !collapsedGroups.has(id));
  const toggleGroups = $<HTMLButtonElement>('#toggle-groups');
  toggleGroups.title = anyOpen ? 'Collapse all groups' : 'Expand all groups';
  toggleGroups.replaceChildren(icon(anyOpen ? 'collapse' : 'expand', 15));
  toggleGroups.onclick = () => setGroupCollapsed(allGroups, anyOpen);

  const selectBtn = $<HTMLButtonElement>('#select-mode');
  selectBtn.replaceChildren(icon('select', 15));
  selectBtn.classList.toggle('active', selecting);
  selectBtn.title = selecting ? 'Stop selecting' : 'Select sessions';
  selectBtn.onclick = () => setSelecting(!selecting);

  const bar = $('#selection');
  bar.hidden = !selecting;
  if (!selecting) return;
  const all = h('button', { type: 'button', textContent: 'All' });
  all.title = 'Select every visible session';
  all.onclick = () => toggleSelected(visibleOrder, true);
  const del = h('button', {
    type: 'button',
    className: 'primary danger',
    textContent: 'Delete',
    disabled: !selected.size,
  });
  del.onclick = deleteSelected;
  const done = h('button', { type: 'button', textContent: 'Done' });
  done.onclick = () => setSelecting(false);
  bar.replaceChildren(
    h('span', { className: 'count', textContent: `${selected.size} selected` }),
    all,
    del,
    done,
  );
}

const VPN_TAGS: Record<VpnProfile['kind'], string> = {
  wireguard: 'wg',
  openvpn: 'ovpn',
  l2tp: 'l2tp',
};

function renderVpns(): void {
  $('#vpns').replaceChildren(
    ...config.vpns.map((v) => {
      const state = vpnState.get(v.id)?.state ?? 'down';
      const toggle = h('button', {
        textContent: state === 'down' || state === 'error' ? 'Up' : 'Down',
      });
      toggle.onclick = () =>
        void guard(() => (toggle.textContent === 'Up' ? moba.vpnUp(v.id) : moba.vpnDown(v.id)));
      return h(
        'li',
        {
          className: 'row',
          title: errorText(
            vpnState.get(v.id)?.error ?? (v.kind === 'l2tp' ? v.server : v.configPath),
          ),
          'data-vpn': v.id,
        },
        h('span', { className: `dot ${state}` }),
        h('span', { className: 'name', textContent: v.name }),
        h('span', { className: 'tag', textContent: VPN_TAGS[v.kind] }),
        actions(
          ...(v.kind === 'wireguard'
            ? []
            : [
                [
                  'terminal',
                  'Terminal inside this VPN',
                  () => void openLocalTerminal(v),
                ] satisfies [IconName, string, () => void],
              ]),
          ['web', 'Browser through this VPN', () => void guard(() => openBlankBrowser(v))],
          ['edit', 'Edit', () => editVpn(v.id)],
          ['trash', 'Delete', () => confirmDelete(`VPN ${v.name}`, () => moba.deleteVpn(v.id))],
        ),
        toggle,
      );
    }),
  );
}

async function refresh(): Promise<void> {
  config = await moba.config();
  renderTree();
  renderVpns();
}

const terminals = new Map<string, Terminal>();
moba.onSshData((id, data) => terminals.get(id)?.write(data));

/**
 * Copy and paste in a terminal: Ctrl+Shift+C / Ctrl+Shift+V like other Linux terminals,
 * Ctrl+C copies when text is selected (else it interrupts as usual), Ctrl+V and
 * Shift+Insert paste, and a right-click menu.
 */
function addClipboard(term: Terminal, el: HTMLElement): void {
  const copy = (): void => {
    const text = term.getSelection();
    if (text) void moba.clipboardWrite(text);
  };
  const paste = async (): Promise<void> => {
    const text = await moba.clipboardRead();
    // Goes where typing goes: the shell, or a password prompt before connecting.
    if (text) term.paste(text);
    term.focus();
  };
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || e.altKey || e.metaKey) return true;
    const key = e.key.toLowerCase();
    const copyKey = e.ctrlKey && key === 'c' && (e.shiftKey || term.hasSelection());
    const pasteKey = (e.ctrlKey && key === 'v') || (e.shiftKey && !e.ctrlKey && e.key === 'Insert');
    if (copyKey) {
      copy();
      if (!e.shiftKey) term.clearSelection();
    } else if (pasteKey) void paste();
    else return true;
    // Also stops the browser's own paste, which would paste a second time.
    e.preventDefault();
    return false;
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      { label: 'Copy', hint: 'Ctrl+Shift+C', action: copy },
      { label: 'Paste', hint: 'Ctrl+Shift+V', action: () => void paste() },
      'separator',
      { label: 'Select all', action: () => term.selectAll() },
      { label: 'Clear', action: () => term.clear() },
    ]);
  });
}

/** Reads a line from the terminal without echoing it, like ssh's password prompt. */
function readSecret(term: Terminal, prompt: string): Promise<string> {
  term.write(prompt);
  return new Promise((resolve) => {
    let value = '';
    const sub = term.onData((d) => {
      for (const ch of d) {
        if (ch === '\r') {
          sub.dispose();
          term.write('\r\n');
          return resolve(value);
        }
        if (ch === '\x7f') value = value.slice(0, -1);
        else if (ch === '\x03') value = '';
        else if (ch >= ' ') value += ch;
      }
    });
  });
}

/** Connects, asking for the password in the terminal when none is saved or it is rejected. */
async function connectSsh(s: Session, term: Terminal, reuseId?: string): Promise<string> {
  let password: string | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      return await moba.sshOpen(s.id, term.cols, term.rows, password, reuseId);
    } catch (err) {
      if (!/authentication/i.test(errorText(err)) || attempt === 3) throw err;
      if (attempt > 0) term.write('Permission denied, please try again.\r\n');
      const who = `${s.username ? `${s.username}@` : ''}${s.host}`;
      password = await readSecret(term, `${who}'s password: `);
    }
  }
}

const exitHandlers = new Map<string, (reason: string) => void>();
moba.onSshExit((id, reason) => exitHandlers.get(id)?.(reason));
const stallHandlers = new Map<string, (stalled: boolean) => void>();
moba.onSshStall((id, stalled) => stallHandlers.get(id)?.(stalled));
const statsBars = new Map<string, StatsBar>();
moba.onSshStats((id, stats) => statsBars.get(id)?.update(stats));

let localCount = 0;

/** A terminal on this computer, or inside a VPN's network; no saved session needed. */
function openLocalTerminal(vpn?: VpnProfile): Promise<void> {
  if (!vpn) localCount++;
  return openTerminal('local', vpn);
}

/** Terminal tabs per VPN, for their titles. */
const vpnTerminals = new Map<string, number>();

/** SSH, Telnet or local terminal tab. SSH tabs also get the file panel. */
async function openTerminal(s: Session | 'local', vpn?: VpnProfile): Promise<void> {
  const local = s === 'local';
  const ssh = !local && s.protocol === 'ssh';
  const term = new Terminal({ cursorBlink: true });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const container = h('div', { className: 'term' });
  const stopStyling = onAppearance((a) => {
    term.options.theme = terminalTheme(a.palette);
    term.options.fontFamily = a.fontFamily;
    term.options.fontSize = a.fontSize;
    if (container.offsetParent) fit.fit();
  });
  const files = ssh ? createFilePanel(`${s.username ? `${s.username}@` : ''}${s.host}`) : undefined;
  const count = vpn ? (vpnTerminals.get(vpn.id) ?? 0) + 1 : localCount;
  if (vpn) vpnTerminals.set(vpn.id, count);
  const title = !local
    ? s.name
    : `${vpn ? `Local · ${vpn.name}` : 'Local'}${count > 1 ? ` ${count}` : ''}`;
  const refit = (): void => void requestAnimationFrame(() => container.offsetParent && fit.fit());
  if (files) files.onLayout = refit;
  const stallNote = h('div', {
    className: 'stall-note',
    hidden: true,
    textContent: 'No reply from the server, waiting…',
    title: 'The session stays open and carries on when the server answers again.',
  });
  const statsBar = ssh ? createStatsBar() : undefined;
  const layout = h(
    'div',
    { className: 'ssh-body' },
    ...(files ? [files.el] : []),
    h('div', { className: 'term-col' }, container, ...(statsBar ? [statsBar.el] : [])),
    stallNote,
  );
  const setStalled = (stalled: boolean): void => {
    stallNote.hidden = !stalled;
    tab.el.classList.toggle('stalled', stalled);
  };

  let tabId: string | undefined;
  let state: 'connecting' | 'connected' | 'closed' = 'connecting';
  const observer = new ResizeObserver(refit);
  const tab = addTab(title, layout, {
    onShow: () => requestAnimationFrame(() => (fit.fit(), term.focus())),
    onClose: () => {
      observer.disconnect();
      stopStyling();
      if (tabId) {
        moba.sshClose(tabId);
        terminals.delete(tabId);
        exitHandlers.delete(tabId);
        stallHandlers.delete(tabId);
        statsBars.delete(tabId);
      }
      term.dispose();
    },
  });
  term.open(container);
  fit.fit();
  observer.observe(container);
  addClipboard(term, container);

  term.onData((d) => {
    if (state === 'connected' && tabId) moba.sshWrite(tabId, d);
    else if (state === 'closed' && d.includes('\r')) void start();
  });
  term.onResize(({ cols, rows }) => tabId && moba.sshResize(tabId, cols, rows));

  const start = async (): Promise<void> => {
    state = 'connecting';
    if (vpn) term.write(`\x1b[2mOpening a shell inside ${vpn.name}…\x1b[0m\r\n`);
    if (!local) {
      const port = s.port ?? DEFAULT_PORTS[s.protocol];
      const who = `${s.username ? `${s.username}@` : ''}${s.host}:${port}`;
      term.write(`\x1b[2m${tabId ? 'Reconnecting' : 'Connecting'} to ${who}…\x1b[0m\r\n`);
    }
    try {
      const id = local
        ? await moba.localOpen(term.cols, term.rows, tabId, vpn?.id)
        : ssh
          ? await connectSsh(s, term, tabId)
          : await moba.telnetOpen(s.id, term.cols, term.rows, tabId);
      if (!tabs.includes(tab)) return moba.sshClose(id);
      tabId = id;
      terminals.set(id, term);
      stallHandlers.set(id, setStalled);
      if (statsBar && settings().serverStats) {
        statsBars.set(id, statsBar);
        moba.sshStats(id, true);
      }
      exitHandlers.set(id, (reason) => {
        state = 'closed';
        setStalled(false);
        statsBar?.update(null);
        const again = local ? 'start a new shell' : 'reconnect';
        term.write(`\r\n\x1b[33m[${reason}]\x1b[0m \x1b[2mPress Enter to ${again}.\x1b[0m\r\n`);
      });
      state = 'connected';
      moba.sshResize(id, term.cols, term.rows);
      term.focus();
      void files?.connect(id);
    } catch (err) {
      state = 'closed';
      term.write(`\x1b[31m${errorText(err)}\x1b[0m \x1b[2mPress Enter to retry.\x1b[0m\r\n`);
      if (await offerInstall(err)) await start();
    }
  };
  await start();
}

async function openWeb(s: Session): Promise<void> {
  openBrowser(s.name, await moba.webOpen(s.id));
}

/** A browser tab with nothing loaded: type an address or a search. Direct, or through a VPN. */
async function openBlankBrowser(vpn?: VpnProfile): Promise<void> {
  openBrowser(undefined, await moba.webBlank(vpn?.id), vpn?.name);
}

/** title: a saved session's name; without one the tab follows the page title. */
function openBrowser(
  title: string | undefined,
  { partition, url }: { partition: string; url: string },
  via?: string,
): void {
  const view = document.createElement('webview');
  view.setAttribute('partition', partition);
  view.setAttribute('src', url);
  const shown = (u: string): string => (u === 'about:blank' ? '' : u);
  const address = h('input', {
    value: shown(url),
    spellcheck: false,
    placeholder: 'Type an address or search',
  });
  const btn = (name: IconName, title: string, fn: () => void): HTMLButtonElement =>
    iconButton(name, title, fn, 16);
  address.onkeydown = (e) => {
    if (e.key !== 'Enter' || !address.value.trim()) return;
    void view.loadURL(addressToUrl(address.value));
    view.focus();
  };
  view.addEventListener('did-navigate', (e) => (address.value = shown(e.url)));
  view.addEventListener('did-navigate-in-page', (e) => (address.value = shown(e.url)));
  if (!title) {
    view.addEventListener('page-title-updated', (e) =>
      setTabTitle(tab, `${e.title || 'Browser'}${via ? ` · ${via}` : ''}`),
    );
  }
  const problem = h('div', { className: 'web-error', hidden: true });
  view.addEventListener('did-start-loading', () => (problem.hidden = true));
  view.addEventListener('did-fail-load', (e) => {
    if (e.errorCode === -3 || !e.isMainFrame) return; // -3: aborted by a new navigation
    showWebError(problem, view, e.validatedURL, e.errorCode, e.errorDescription);
  });
  const bar = h(
    'div',
    { className: 'web-bar' },
    btn('back', 'Back', () => view.canGoBack() && view.goBack()),
    btn('forward', 'Forward', () => view.canGoForward() && view.goForward()),
    btn('reload', 'Reload', () => view.reload()),
    address,
    ...(via
      ? [h('span', { className: 'tag', textContent: via, title: `Through the VPN ${via}` })]
      : []),
  );
  const wrap = h(
    'div',
    { className: 'view active web' },
    bar,
    h('div', { className: 'web-body' }, view, problem),
  );
  wrap.style.position = 'static';
  wrap.style.flex = '1';
  const tab = addTab(title ?? `Browser${via ? ` · ${via}` : ''}`, wrap, {
    onShow: () => !title && !address.value && requestAnimationFrame(() => address.focus()),
  });
}

const WEB_HINTS: Record<number, string> = {
  [-102]:
    'Nothing accepted the connection on that port. Check the port, and http vs https. If the device is only reachable over a VPN, make sure this session or its group uses it.',
  [-105]: 'The name could not be resolved. Try the IP address instead.',
  [-109]: 'The address is unreachable from this network. Is the VPN up?',
  [-118]: 'No answer. The device may be down, or a firewall is dropping the traffic.',
  [-100]: 'The device closed the connection. Many devices only answer on https (or only on http).',
  [-101]: 'The connection was reset. Many devices only answer on https (or only on http).',
  [-107]:
    'The secure connection failed. This is often http on an https port or the other way round.',
  [-113]:
    'This device only offers old TLS versions or ciphers that the built-in browser no longer supports. Try http:// if the device offers it.',
  [-130]: 'The VPN for this session is not up, so the page was blocked instead of going direct.',
  [-200]: 'You chose not to trust this certificate.',
  [-202]: 'You chose not to trust this certificate.',
};

function showWebError(
  box: HTMLElement,
  view: Electron.WebviewTag,
  url: string,
  code: number,
  description: string,
): void {
  const other = url.startsWith('https:')
    ? url.replace(/^https:/, 'http:')
    : url.replace(/^http:/, 'https:');
  const retry = h('button', { type: 'button', textContent: 'Try again' });
  retry.onclick = () => view.loadURL(url);
  const swap = h('button', {
    type: 'button',
    textContent: `Try ${other.split(':')[0]}://`,
  });
  swap.onclick = () => view.loadURL(other);
  box.replaceChildren(
    h('h2', { textContent: 'This page could not be opened' }),
    h('code', { textContent: url }),
    h('p', { textContent: WEB_HINTS[code] ?? 'The built-in browser could not load this page.' }),
    h('p', { className: 'muted', textContent: `${description} (${code})` }),
    h('div', { className: 'buttons' }, retry, swap),
  );
  box.hidden = false;
}

async function open(s: Session): Promise<void> {
  await guard(async () => {
    if (s.protocol === 'ssh' || s.protocol === 'telnet') await openTerminal(s);
    else if (s.protocol === 'web') await openWeb(s);
    else {
      await moba.rdpOpen(s.id);
      toast(`${s.name}: RDP window opened`);
    }
  });
}

/* ---------- Boot ---------- */

labelled($('#add-session'), 'plus', 'Session', 12);
labelled($('#add-group'), 'plus', 'Group', 12);
labelled($('#add-vpn'), 'plus', 'VPN', 12);
$('#settings').replaceChildren(icon('gear', 16));
$('#new-local').replaceChildren(icon('terminal', 16));
labelled($('#empty-local'), 'terminal', 'Open a local terminal', 14);
labelled($('#empty-web'), 'web', 'Open a browser', 14);
$('#new-web').replaceChildren(icon('web', 16));
/** With VPNs saved, the terminal and browser buttons ask where: here, or inside a VPN. */
function openWhere(
  button: HTMLElement,
  here: string,
  vpns: VpnProfile[],
  open: (vpn?: VpnProfile) => Promise<void>,
): void {
  if (!vpns.length) return void guard(() => open());
  const r = button.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, [
    { label: here, action: () => void guard(() => open()) },
    'separator',
    ...vpns.map((v) => ({
      label: `Inside ${v.name}`,
      hint: vpnState.get(v.id)?.state === 'up' ? 'up' : VPN_TAGS[v.kind],
      action: () => void guard(() => open(v)),
    })),
  ]);
}
for (const id of ['#new-web', '#empty-web']) {
  $(id).onclick = () =>
    openWhere($(id), 'Direct (this computer)', config.vpns, (v) => openBlankBrowser(v));
}
for (const id of ['#new-local', '#empty-local']) {
  $(id).onclick = () =>
    openWhere(
      $(id),
      'On this computer',
      config.vpns.filter((v) => v.kind !== 'wireguard'),
      (v) => openLocalTerminal(v),
    );
}
// Ctrl+Shift+T (local terminal) and Ctrl+Shift+B (browser) work from anywhere, even in a terminal.
addEventListener(
  'keydown',
  (e) => {
    if (!e.ctrlKey || !e.shiftKey || e.altKey) return;
    if (e.code === 'KeyT') void openLocalTerminal();
    else if (e.code === 'KeyB') void guard(openBlankBrowser);
    else return;
    e.preventDefault();
    e.stopPropagation();
  },
  true,
);
moba.onShortcut((name) =>
  name === 'terminal' ? void openLocalTerminal() : void guard(openBlankBrowser),
);
$('#add-session').onclick = () => editSession();
$('#add-group').onclick = () => editGroup();
$('#add-vpn').onclick = () => editVpn();
$('#settings').onclick = () => {
  const r = $('#settings').getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, [
    { label: 'Settings…', action: openSettings },
    { label: 'Passwords…', action: () => void guard(openPasswords) },
    'separator',
    { label: 'Export sessions…', action: () => void guard(openExport) },
    { label: 'Import sessions…', action: () => void importSessions(refresh) },
  ]);
};
initLayoutButton($('#layout') as HTMLButtonElement);
listenForPrompts();
$('#filter').oninput = renderTree;
$('#tree').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selecting) setSelecting(false);
  if (e.key === 'Delete' && selected.size) deleteSelected();
});
moba.onVpnStatus((s) => {
  vpnState.set(s.id, s);
  // A missing tool: offer to install it (the same offer as the failed action's, if any).
  if (s.state === 'error' && s.error) {
    void offerInstall(s.error).then(
      (offered) => offered || toast(`VPN: ${errorText(s.error)}`, true),
    );
  }
  renderVpns();
});

void (async () => {
  await loadSettings();
  for (const s of await moba.vpnStatus()) vpnState.set(s.id, s);
  await refresh();
  await askMasterOnFirstRun();
})();
