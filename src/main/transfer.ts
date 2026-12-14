// Export and import of groups and sessions. With passwords, the whole file is encrypted
// with a password chosen for the export (hostnames and usernames are worth hiding too);
// without, it is plain JSON.
import type { Group, Session } from '../shared/types';
import { checkStrength } from './vault';
import { open, seal, WrongPassword, type Sealed } from './sealed';

export const FORMAT = 'mobalinux-sessions';

export interface Bundle {
  groups: Group[];
  sessions: Session[];
  /** Session id -> password. */
  passwords?: Record<string, string>;
}

type ExportFile =
  | ({ format: typeof FORMAT; version: 1; encrypted: false } & Omit<Bundle, 'passwords'>)
  | { format: typeof FORMAT; version: 1; encrypted: true; sealed: Sealed };

export async function writeExport(bundle: Bundle, password?: string): Promise<string> {
  const clean: Bundle = {
    groups: bundle.groups.map(pickGroup),
    sessions: bundle.sessions.map(pickSession),
    ...(bundle.passwords ? { passwords: bundle.passwords } : {}),
  };
  let file: ExportFile;
  if (password !== undefined) {
    checkStrength(password);
    file = {
      format: FORMAT,
      version: 1,
      encrypted: true,
      sealed: await seal(password, JSON.stringify(clean)),
    };
  } else {
    if (clean.passwords) throw new Error('Passwords can only be exported encrypted');
    file = {
      format: FORMAT,
      version: 1,
      encrypted: false,
      groups: clean.groups,
      sessions: clean.sessions,
    };
  }
  return `${JSON.stringify(file, null, 2)}\n`;
}

function parseFile(text: string): ExportFile {
  let file: ExportFile;
  try {
    file = JSON.parse(text) as ExportFile;
  } catch {
    throw new Error('This is not a MobaLinux export file');
  }
  if (file?.format !== FORMAT) throw new Error('This is not a MobaLinux export file');
  if (file.version !== 1) throw new Error('This export is from a newer MobaLinux; update first');
  return file;
}

export function isEncrypted(text: string): boolean {
  return parseFile(text).encrypted;
}

/** Reads an export; password is needed for encrypted files. */
export async function readExport(text: string, password?: string): Promise<Bundle> {
  const file = parseFile(text);
  let raw: unknown;
  if (file.encrypted) {
    if (password === undefined) throw new WrongPassword('This file needs its export password');
    try {
      raw = JSON.parse(await open(password, file.sealed));
    } catch (err) {
      throw err instanceof WrongPassword ? new WrongPassword('Wrong export password') : err;
    }
  } else raw = file;
  const b = raw as Partial<Bundle>;
  if (!Array.isArray(b.groups) || !Array.isArray(b.sessions)) {
    throw new Error('The export file is damaged');
  }
  const passwords: Record<string, string> = {};
  if (b.passwords && typeof b.passwords === 'object') {
    for (const [id, pw] of Object.entries(b.passwords)) {
      if (typeof pw === 'string' && pw) passwords[id] = pw;
    }
  }
  return {
    groups: b.groups.filter(hasId).map(pickGroup),
    sessions: b.sessions.filter(hasId).map(pickSession),
    ...(Object.keys(passwords).length ? { passwords } : {}),
  };
}

const ID = /^[\w-]{1,64}$/;
const hasId = (x: unknown): x is { id: string } =>
  typeof x === 'object' && x !== null && ID.test(String((x as { id?: unknown }).id));

/** Only known fields, so a crafted file can't smuggle anything else into the config. */
function pickGroup(g: Group): Group {
  return strip({ id: g.id, name: g.name, vpnId: g.vpnId });
}

function pickSession(s: Session): Session {
  return strip({
    id: s.id,
    name: s.name,
    protocol: s.protocol,
    groupId: s.groupId,
    vpnId: s.vpnId,
    host: s.host,
    port: s.port,
    username: s.username,
    keyPath: s.keyPath,
    url: s.url,
  });
}

function strip<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
