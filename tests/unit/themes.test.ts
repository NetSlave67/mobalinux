import { describe, expect, it } from 'vitest';
import { THEMES, themeById } from '../../src/shared/themes';
import { parseFamilies } from '../../src/main/fonts';

describe('themes', () => {
  it('ships the classic look plus the Omarchy palettes', () => {
    expect(THEMES[0].id).toBe('classic');
    const ids = THEMES.map((t) => t.id);
    for (const id of [
      'tokyo-night',
      'catppuccin',
      'catppuccin-latte',
      'solitude',
      'gruvbox',
      'nord',
    ]) {
      expect(ids).toContain(id);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has a complete, valid palette for every theme', () => {
    for (const t of THEMES) {
      expect(['dark', 'light']).toContain(t.mode);
      for (const [key, value] of Object.entries(t)) {
        if (key === 'id' || key === 'name' || key === 'mode') continue;
        expect(value, `${t.id}.${key}`).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });

  it('falls back to the classic look for unknown ids', () => {
    expect(themeById('tokyo-night').name).toBe('Tokyo Night');
    expect(themeById('gone').id).toBe('classic');
  });
});

describe('parseFamilies', () => {
  it('keeps text fonts, first name only, sorted and unique', () => {
    const out = [
      'JetBrainsMono Nerd Font,JetBrainsMono NF',
      'Noto Color Emoji',
      'Liberation Mono',
      'omarchy',
      'Symbols Nerd Font Mono',
      'Liberation Mono',
      'Bad"Font;',
      '',
    ].join('\n');
    expect(parseFamilies(out)).toEqual(['JetBrainsMono Nerd Font', 'Liberation Mono']);
  });
});
