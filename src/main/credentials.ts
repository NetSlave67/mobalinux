// Where saved passwords live: the desktop keyring by default, or the vault once the user
// sets a master password. Switching moves every saved password across.
import type { Secrets } from './secrets';
import { checkStrength, type Vault } from './vault';

export type PasswordStore = Pick<Secrets, 'get' | 'delete'> & {
  set(id: string, label: string, password: string): Promise<void>;
};

export class Credentials {
  constructor(
    private readonly keyring: PasswordStore,
    private readonly vault: Vault,
  ) {}

  /** True when a master password protects the saved passwords. */
  protectedByMaster(): boolean {
    return this.vault.exists();
  }

  unlocked(): boolean {
    return this.vault.unlocked();
  }

  get(id: string): Promise<string | undefined> {
    return this.vault.exists() ? this.vault.get(id) : this.keyring.get(id);
  }

  set(id: string, label: string, password: string): Promise<void> {
    return this.vault.exists()
      ? this.vault.set(id, password)
      : this.keyring.set(id, label, password);
  }

  delete(id: string): Promise<void> {
    return this.vault.exists() ? this.vault.delete(id) : this.keyring.delete(id);
  }

  /**
   * Turns the master password on: copies the passwords of these sessions from the keyring
   * into a new vault, then removes them from the keyring.
   */
  async enableMaster(master: string, ids: string[]): Promise<void> {
    if (this.vault.exists()) throw new Error('A master password is already set');
    checkStrength(master);
    const items: Record<string, string> = {};
    for (const id of ids) {
      const pw = await this.keyring.get(id);
      if (pw !== undefined) items[id] = pw;
    }
    await this.vault.create(master, items);
    for (const id of Object.keys(items)) await this.keyring.delete(id);
  }

  /** Turns it off: moves the passwords back into the keyring, then deletes the vault. */
  async disableMaster(master: string, label: (id: string) => string): Promise<void> {
    await this.vault.verify(master);
    await this.vault.unlock(master);
    const items = await this.vault.all();
    // All in the keyring before the vault goes, so a keyring failure loses nothing.
    for (const [id, pw] of Object.entries(items)) await this.keyring.set(id, label(id), pw);
    this.vault.destroy();
  }

  changeMaster(current: string, next: string): Promise<void> {
    return this.vault.changeMaster(current, next);
  }

  verifyMaster(master: string): Promise<void> {
    return this.vault.verify(master);
  }

  lock(): void {
    this.vault.lock();
  }

  /** Every saved password, after confirming the master password. */
  async reveal(master: string): Promise<Record<string, string>> {
    await this.vault.verify(master);
    if (!this.vault.unlocked()) await this.vault.unlock(master);
    return this.vault.all();
  }
}
