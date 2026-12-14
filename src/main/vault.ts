// Saved passwords protected by a master password, in one encrypted file (vault.json next
// to config.json). Unlocked once per run: the key stays in memory until the app quits or
// the user locks it. The master password itself is never stored, so it can't be recovered.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  checkSealed,
  deriveKey,
  newKdf,
  openWithKey,
  sealWithKey,
  WrongPassword,
  type Kdf,
  type Sealed,
} from './sealed';

type Items = Record<string, string>;

/** Asks the person for the master password; undefined when they cancel. */
export type AskMaster = (retry: boolean) => Promise<string | undefined>;

export const MIN_MASTER = 8;

export class Vault {
  private open?: { key: Buffer; kdf: Kdf; items: Items };
  private unlocking?: Promise<void>;

  constructor(
    private readonly file: string,
    private readonly ask: AskMaster,
    private readonly kdfParams?: Omit<Kdf, 'name' | 'salt'>,
  ) {}

  exists(): boolean {
    return existsSync(this.file);
  }

  unlocked(): boolean {
    return !!this.open;
  }

  /** Creates the vault with these items and leaves it unlocked. */
  async create(master: string, items: Items): Promise<void> {
    checkStrength(master);
    const kdf = newKdf(this.kdfParams);
    this.open = { key: await deriveKey(master, kdf), kdf, items: { ...items } };
    this.persist();
  }

  async unlock(master: string): Promise<void> {
    const sealed = this.read();
    const key = await deriveKey(master, sealed.kdf);
    let items: Items;
    try {
      items = JSON.parse(openWithKey(key, sealed)) as Items;
    } catch (err) {
      throw err instanceof WrongPassword ? new WrongPassword('Wrong master password') : err;
    }
    this.open = { key, kdf: sealed.kdf, items };
  }

  /** Checks a master password without changing anything (to confirm sensitive actions). */
  async verify(master: string): Promise<void> {
    const sealed = this.read();
    try {
      openWithKey(await deriveKey(master, sealed.kdf), sealed);
    } catch (err) {
      throw err instanceof WrongPassword ? new WrongPassword('Wrong master password') : err;
    }
  }

  lock(): void {
    this.open?.key.fill(0);
    this.open = undefined;
  }

  async get(id: string): Promise<string | undefined> {
    return (await this.items())[id];
  }

  async set(id: string, password: string): Promise<void> {
    (await this.items())[id] = password;
    this.persist();
  }

  async delete(id: string): Promise<void> {
    const items = await this.items();
    if (!(id in items)) return;
    delete items[id];
    this.persist();
  }

  /** Every saved password, by session id. */
  async all(): Promise<Items> {
    return { ...(await this.items()) };
  }

  async changeMaster(current: string, next: string): Promise<void> {
    checkStrength(next);
    await this.verify(current);
    const items = await this.all();
    const kdf = newKdf(this.kdfParams);
    this.lock();
    this.open = { key: await deriveKey(next, kdf), kdf, items };
    this.persist();
  }

  /** Removes the vault file (after its passwords were moved elsewhere). */
  destroy(): void {
    this.lock();
    rmSync(this.file, { force: true });
  }

  /** The open items, asking for the master password first if needed. */
  private async items(): Promise<Items> {
    if (!this.open) {
      this.unlocking ??= this.askUntilUnlocked().finally(() => (this.unlocking = undefined));
      await this.unlocking;
    }
    return this.open!.items;
  }

  private async askUntilUnlocked(): Promise<void> {
    for (let retry = false; ; retry = true) {
      const master = await this.ask(retry);
      if (master === undefined) {
        throw new Error('Saved passwords are locked. Unlock them with your master password.');
      }
      try {
        return await this.unlock(master);
      } catch (err) {
        if (!(err instanceof WrongPassword)) throw err;
      }
    }
  }

  private read(): Sealed {
    const sealed = JSON.parse(readFileSync(this.file, 'utf8')) as Sealed;
    checkSealed(sealed);
    return sealed;
  }

  private persist(): void {
    const { key, kdf, items } = this.open!;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(sealWithKey(key, kdf, JSON.stringify(items))), {
      mode: 0o600,
    });
    renameSync(tmp, this.file);
  }
}

export function checkStrength(password: string): void {
  if (typeof password !== 'string' || [...password].length < MIN_MASTER) {
    throw new Error(`Use at least ${MIN_MASTER} characters`);
  }
}
