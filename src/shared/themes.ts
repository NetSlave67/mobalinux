import { OMARCHY_THEMES } from './omarchy-themes';

/** A colour palette, using the same names as Omarchy's colors.toml. */
export interface Palette {
  id: string;
  name: string;
  mode: string;
  accent: string;
  selection: string;
  muted: string;
  background: string;
  darkBackground: string;
  darkerBackground: string;
  lighterBackground: string;
  foreground: string;
  darkForeground: string;
  brightForeground: string;
  red: string;
  yellow: string;
  green: string;
  cyan: string;
  blue: string;
  magenta: string;
  brightRed: string;
  brightYellow: string;
  brightGreen: string;
  brightCyan: string;
  brightBlue: string;
  brightMagenta: string;
}

/** The original MobaLinux look. */
const CLASSIC: Palette = {
  id: 'classic',
  name: 'MobaLinux Classic',
  mode: 'dark',
  accent: '#5b9cf5',
  selection: '#2c3a52',
  muted: '#2a2e38',
  background: '#15171c',
  darkBackground: '#1c1f26',
  darkerBackground: '#101216',
  lighterBackground: '#1d2027',
  foreground: '#d6d9e0',
  darkForeground: '#858b98',
  brightForeground: '#f0f2f5',
  red: '#e06464',
  yellow: '#e0b64e',
  green: '#4fbf7f',
  cyan: '#5fd3c4',
  blue: '#82aaff',
  magenta: '#c792ea',
  brightRed: '#ff7b7b',
  brightYellow: '#f7b267',
  brightGreen: '#a5d6a7',
  brightCyan: '#7fe0d4',
  brightBlue: '#9bbcff',
  brightMagenta: '#d7a8f0',
};

export const THEMES: Palette[] = [CLASSIC, ...OMARCHY_THEMES];

export const themeById = (id: string): Palette => THEMES.find((t) => t.id === id) ?? CLASSIC;

/** Fonts shipped with the app, so they work on every distro. */
export const BUNDLED_FONTS = ['JetBrains Mono', 'Hack'];
