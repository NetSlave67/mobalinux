// Launching the user's own editor for "Open in my editor".
import { spawn } from 'node:child_process';
import type { EditorChoice } from '../shared/types';

/**
 * Splits a command line like a shell would (quotes and backslashes, no expansion) and puts
 * the file where `{file}` appears, or at the end.
 */
export function buildCommand(command: string, file: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < command.length) cur += command[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (c === '\\' && i + 1 < command.length) {
      cur += command[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) args.push(cur);
      cur = '';
      started = false;
    } else {
      cur += c;
      started = true;
    }
  }
  if (quote) throw new Error('Unclosed quote in editor command');
  if (started) args.push(cur);
  if (!args.length) throw new Error('Editor command is empty');
  const withFile = args.map((a) => a.replaceAll('{file}', file));
  return args.some((a) => a.includes('{file}')) ? withFile : [...withFile, file];
}

const GUI: [string, string][] = [
  ['code', 'VS Code'],
  ['codium', 'VSCodium'],
  ['cursor', 'Cursor'],
  ['zed', 'Zed'],
  ['subl', 'Sublime Text'],
  ['gnome-text-editor', 'GNOME Text Editor'],
  ['gedit', 'gedit'],
  ['kate', 'Kate'],
  ['mousepad', 'Mousepad'],
  ['xed', 'Xed'],
  ['pluma', 'Pluma'],
];

const TERMINAL_EDITORS: [string, string][] = [
  ['nvim', 'Neovim'],
  ['vim', 'Vim'],
  ['hx', 'Helix'],
  ['micro', 'micro'],
  ['nano', 'nano'],
];

/** Terminal emulators and how to run a command in them. */
const TERMINALS: [string, string][] = [
  ['xdg-terminal-exec', 'xdg-terminal-exec'],
  ['ghostty', 'ghostty -e'],
  ['kitty', 'kitty'],
  ['alacritty', 'alacritty -e'],
  ['foot', 'foot'],
  ['wezterm', 'wezterm start --'],
  ['gnome-terminal', 'gnome-terminal --'],
  ['konsole', 'konsole -e'],
  ['xterm', 'xterm -e'],
];

/** Editors found on this machine, best guesses first. */
export function detectEditors(has: (cmd: string) => boolean): EditorChoice[] {
  const out: EditorChoice[] = [{ label: 'System default app', command: '' }];
  if (has('omarchy-launch-editor')) {
    out.push({ label: 'Omarchy default editor', command: 'omarchy-launch-editor' });
  }
  for (const [bin, label] of GUI) if (has(bin)) out.push({ label, command: bin });
  const term = TERMINALS.find(([bin]) => has(bin));
  if (term) {
    for (const [bin, label] of TERMINAL_EDITORS) {
      if (has(bin)) out.push({ label: `${label} (in ${term[0]})`, command: `${term[1]} ${bin}` });
    }
  }
  return out;
}

/** Starts the editor detached; rejects if it can't be started or exits with an error at once. */
export function launchEditor(command: string, file: string, graceMs = 800): Promise<void> {
  const [bin, ...args] = buildCommand(command, file);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.stderr?.destroy();
      child.unref();
      resolve();
    }, graceMs);
    child.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new Error(err.code === 'ENOENT' ? `"${bin}" was not found` : err.message));
    });
    // 'close' (not 'exit') so everything the program wrote to stderr has arrived.
    child.once('close', (code) => {
      if (code === 0 || code === null) return; // GUI editors often hand off and exit 0
      clearTimeout(timer);
      reject(new Error(`${bin} exited with code ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  });
}
