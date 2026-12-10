// Applies the chosen colour theme and fonts to the UI, terminals and editors.
import type { ITheme } from '@xterm/xterm';
import type { Settings } from '../shared/types';
import { themeById, type Palette } from '../shared/themes';

const FALLBACK = '"Symbols Nerd Font Mono", "Symbols Nerd Font", monospace';

export const monoStack = (font: string): string => `"${font}", ${FALLBACK}`;

/** xterm.js colours for a palette. */
export function terminalTheme(p: Palette): ITheme {
  return {
    background: p.background,
    foreground: p.foreground,
    cursor: p.accent,
    cursorAccent: p.background,
    selectionBackground: p.selection,
    black: p.mode === 'light' ? p.brightForeground : p.darkerBackground,
    red: p.red,
    green: p.green,
    yellow: p.yellow,
    blue: p.blue,
    magenta: p.magenta,
    cyan: p.cyan,
    white: p.mode === 'light' ? p.darkerBackground : p.foreground,
    brightBlack: p.darkForeground,
    brightRed: p.brightRed,
    brightGreen: p.brightGreen,
    brightYellow: p.brightYellow,
    brightBlue: p.brightBlue,
    brightMagenta: p.brightMagenta,
    brightCyan: p.brightCyan,
    brightWhite: p.mode === 'light' ? p.foreground : p.brightForeground,
  };
}

export interface Appearance {
  palette: Palette;
  fontFamily: string;
  fontSize: number;
}

let current: Appearance | undefined;
const listeners = new Set<(a: Appearance) => void>();

/** Calls `fn` now and whenever the appearance changes. Returns an unsubscribe function. */
export function onAppearance(fn: (a: Appearance) => void): () => void {
  listeners.add(fn);
  if (current) fn(current);
  return () => void listeners.delete(fn);
}

export async function applyAppearance(s: Settings): Promise<void> {
  const palette = themeById(s.theme);
  const fontFamily = monoStack(s.font);
  const root = document.documentElement.style;
  const vars: Record<string, string> = {
    '--bg': palette.background,
    '--panel': palette.darkBackground,
    '--text': palette.foreground,
    '--accent': palette.accent,
    '--ok': palette.green,
    '--warn': palette.yellow,
    '--bad': palette.red,
    '--selection': palette.selection,
    '--magenta': palette.magenta,
    '--cyan': palette.cyan,
    '--blue': palette.blue,
    '--yellow': palette.brightYellow,
    '--green': palette.green,
    '--comment': palette.darkForeground,
    '--mono-font': fontFamily,
    '--mono-size': `${s.fontSize}px`,
    '--ui-font': s.uiFont === 'mono' ? fontFamily : 'system-ui, sans-serif',
  };
  for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
  root.setProperty('color-scheme', palette.mode === 'light' ? 'light' : 'dark');
  document.documentElement.dataset.mode = palette.mode;
  // Terminals measure glyphs once, so make sure the font has loaded first.
  await document.fonts.load(`${s.fontSize}px "${s.font}"`).catch(() => undefined);
  current = { palette, fontFamily, fontSize: s.fontSize };
  for (const fn of listeners) fn(current);
}
