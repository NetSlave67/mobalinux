// App settings: appearance, which editor "Open in my editor" uses, and what double-click does.
import { DEFAULT_SETTINGS, type EditorChoice, type Settings } from '../shared/types';
import { BUNDLED_FONTS, THEMES } from '../shared/themes';
import { applyAppearance } from './appearance';
import { $, errorText, h, moba, toast } from './dom';

let current: Settings = { ...DEFAULT_SETTINGS };
let editors: EditorChoice[] = [];
let fonts: string[] = [];

export async function loadSettings(): Promise<void> {
  [current, editors, fonts] = await Promise.all([moba.settings(), moba.editors(), moba.fonts()]);
  await applyAppearance(current);
}

function fontOptions(selected: string): HTMLOptionElement[] {
  const installed = fonts.filter((f) => !BUNDLED_FONTS.includes(f));
  if (!BUNDLED_FONTS.includes(selected) && !installed.includes(selected)) installed.push(selected);
  return [
    ...BUNDLED_FONTS.map((f) => h('option', { value: f, textContent: `${f} (built in)` })),
    ...installed.map((f) => h('option', { value: f, textContent: f })),
  ];
}

export const settings = (): Settings => current;

/** Short name of the configured editor, for menus. */
export function editorName(): string {
  const cmd = current.editorCommand;
  if (!cmd) return 'system default app';
  const known = editors.find((e) => e.command === cmd)?.label;
  const program = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd);
  return known ?? (program?.[1] ?? program?.[2] ?? program?.[3] ?? cmd).split('/').pop()!;
}

export function openSettings(): void {
  const dlg = $<HTMLDialogElement>('#dialog');
  const custom = '__custom__';
  const known = editors.some((e) => e.command === current.editorCommand);
  const choice = h(
    'select',
    { name: 'editor' },
    ...editors.map((e) => h('option', { value: e.command, textContent: e.label })),
    h('option', { value: custom, textContent: 'Custom command…' }),
  );
  choice.value = known ? current.editorCommand : custom;
  const command = h('input', {
    name: 'editorCommand',
    value: current.editorCommand,
    spellcheck: false,
    placeholder: 'e.g. code --wait {file}  or  foot nvim',
  });
  const commandLabel = h(
    'label',
    {},
    'Command (the file is added at the end, or where {file} is)',
    command,
  );
  const sync = (): void => void commandLabel.classList.toggle('hidden', choice.value !== custom);
  choice.onchange = sync;
  sync();
  const dbl = h(
    'select',
    { name: 'doubleClick' },
    h('option', { value: 'builtin', textContent: 'Opens the built-in editor' }),
    h('option', { value: 'external', textContent: 'Opens my editor' }),
  );
  dbl.value = current.doubleClick;

  const theme = h(
    'select',
    { name: 'theme' },
    ...THEMES.map((t) =>
      h('option', { value: t.id, textContent: t.mode === 'light' ? `${t.name} (light)` : t.name }),
    ),
  );
  theme.value = current.theme;
  const font = h('select', { name: 'font' }, ...fontOptions(current.font));
  font.value = current.font;
  const size = h('input', {
    name: 'fontSize',
    type: 'number',
    min: '9',
    max: '24',
    value: String(current.fontSize),
  });
  const uiFont = h(
    'select',
    { name: 'uiFont' },
    h('option', { value: 'system', textContent: 'System font' }),
    h('option', { value: 'mono', textContent: 'Same as terminal' }),
  );
  uiFont.value = current.uiFont;
  const stats = h('input', { type: 'checkbox', name: 'serverStats', checked: current.serverStats });
  const appearance = (): Settings => ({
    ...current,
    theme: theme.value,
    font: font.value,
    fontSize: Math.min(24, Math.max(9, Math.round(Number(size.value)) || current.fontSize)),
    uiFont: uiFont.value as Settings['uiFont'],
  });
  // Preview while choosing; Cancel (or Escape) puts the saved look back.
  const preview = (): void => void applyAppearance(appearance());
  theme.onchange = font.onchange = uiFont.onchange = size.oninput = preview;
  let saved = false;
  dlg.addEventListener('close', () => saved || void applyAppearance(current), { once: true });

  const error = h('p', { className: 'error' });
  const cancel = h('button', { type: 'button', textContent: 'Cancel' });
  cancel.onclick = () => dlg.close();

  const form = h(
    'form',
    { method: 'dialog' },
    h('h2', { textContent: 'Settings' }),
    h('label', {}, 'Theme', theme),
    h('label', { className: 'half' }, 'Terminal and editor font', font),
    h('label', { className: 'half' }, 'Size', size),
    h('label', {}, 'Interface font', uiFont),
    h('hr'),
    h('label', {}, 'My editor (for “Open in my editor”)', choice),
    commandLabel,
    h('label', {}, 'Double-clicking a remote file', dbl),
    h('hr'),
    h(
      'label',
      { className: 'check', title: 'Applies to SSH sessions opened from now on' },
      stats,
      'Show CPU, memory and disk of Linux and MikroTik servers under SSH terminals',
    ),
    error,
    h(
      'div',
      { className: 'buttons' },
      cancel,
      h('button', { className: 'primary', textContent: 'Save' }),
    ),
  );
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const { theme, font, fontSize, uiFont } = appearance();
      current = await moba.saveSettings({
        editorCommand: choice.value === custom ? command.value : choice.value,
        doubleClick: dbl.value as Settings['doubleClick'],
        theme,
        font,
        fontSize,
        uiFont,
        serverStats: stats.checked,
      });
      saved = true;
      dlg.close();
      toast('Settings saved');
    } catch (err) {
      error.textContent = errorText(err);
    }
  };
  dlg.replaceChildren(form);
  dlg.showModal();
}
