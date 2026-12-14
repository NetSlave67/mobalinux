// One entry per open SSH tab: the terminal connection, plus a separate connection for
// SFTP. Keeping file transfers off the terminal's connection means a server that chokes
// on SFTP (or a big transfer stalling) can't take the shell down with it.
import { randomUUID } from 'node:crypto';
import type { Client } from 'ssh2';
import type { Session } from '../shared/types';
import type { Log } from './log';
import { connect, describeError, onStall, openShell, type SshOptions, type SshShell } from './ssh';
import { openSftp, RemoteFs } from './sftp';

export interface Target {
  session: Session;
  opts: SshOptions;
}

export interface SshTabEvents {
  data(tabId: string, text: string): void;
  exit(tabId: string, reason: string): void;
  /** The server went quiet for a while (true) or was heard from again (false). */
  stall?(tabId: string, stalled: boolean): void;
}

interface Tab {
  sessionId: string;
  /** Kept in memory only while the tab is open, so SFTP can log in without asking again. */
  password?: string;
  label: string;
  shell: SshShell;
  lastError?: Error;
  exitCode?: number | null;
  closedByUser?: boolean;
  fs?: Promise<{ client: Client; fs: RemoteFs }>;
}

export class SshTabs {
  private tabs = new Map<string, Tab>();

  constructor(
    /** Looks up the session and builds connection options (saved password, VPN port...). */
    private readonly resolve: (sessionId: string, password?: string) => Promise<Target>,
    private readonly events: SshTabEvents,
    private readonly log: Pick<Log, 'write'> = { write: () => undefined },
  ) {}

  async open(
    sessionId: string,
    size: { cols: number; rows: number },
    password?: string,
    /** Reconnecting a tab keeps its id, so editors and the file panel carry on. */
    tabId: string = randomUUID(),
  ): Promise<string> {
    if (this.tabs.has(tabId)) throw new Error('This tab is already connected');
    const target = await this.resolve(sessionId, password);
    const s = target.session;
    const label = `${s.name} (${s.host}:${s.port ?? 22})`;
    this.log.write('ssh', `${label}: connecting${target.opts.proxyPort ? ' via VPN' : ''}`);
    let shell: SshShell;
    try {
      shell = await openShell(s, target.opts, size);
    } catch (err) {
      this.log.write('ssh', `${label}: failed: ${(err as Error).message}`);
      throw err;
    }
    this.log.write('ssh', `${label}: connected`);

    const tab: Tab = { sessionId, password, label, shell };
    this.tabs.set(tabId, tab);

    const forward = (d: Buffer): void => this.events.data(tabId, d.toString('utf8'));
    shell.stream.on('data', forward);
    shell.stream.stderr.on('data', forward);
    shell.stream.on('exit', (code: number | null) => (tab.exitCode = code));
    shell.stream.on('close', () => shell.client.end());
    shell.client.on('error', (err) => (tab.lastError = err));
    onStall(shell.client, (stalled) => {
      this.log.write(
        'ssh',
        `${label}: ${stalled ? 'no reply from the server, waiting' : 'server answering again'}`,
      );
      this.events.stall?.(tabId, stalled);
    });
    shell.client.on('close', () => {
      this.tabs.delete(tabId);
      void tab.fs?.then((f) => f.client.end()).catch(() => undefined);
      const reason = this.reason(tab);
      this.log.write('ssh', `${label}: closed: ${reason}`);
      this.events.exit(tabId, reason);
    });
    return tabId;
  }

  private reason(tab: Tab): string {
    if (tab.closedByUser) return 'Disconnected';
    if (tab.lastError) return describeError(tab.lastError);
    if (tab.exitCode !== undefined) return `Session ended (exit code ${tab.exitCode ?? '?'})`;
    return 'Connection closed by the server';
  }

  has(tabId: string): boolean {
    return this.tabs.has(tabId);
  }

  write(tabId: string, data: string): void {
    this.tabs.get(tabId)?.shell.stream.write(data);
  }

  resize(tabId: string, cols: number, rows: number): void {
    this.tabs.get(tabId)?.shell.stream.setWindow(rows, cols, 0, 0);
  }

  close(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.closedByUser = true;
    tab.shell.client.end();
  }

  closeAll(): void {
    for (const id of [...this.tabs.keys()]) this.close(id);
  }

  /** The tab's file system, on its own connection; reopened if that connection dropped. */
  fs(tabId: string): Promise<RemoteFs> {
    const tab = this.tabs.get(tabId);
    if (!tab) return Promise.reject(new Error('The SSH connection for this tab is closed'));
    if (!tab.fs) {
      const opening = (async () => {
        const target = await this.resolve(tab.sessionId, tab.password);
        const client = await connect(target.session, target.opts);
        client.on('close', () => {
          if (tab.fs === opening) tab.fs = undefined;
          this.log.write('sftp', `${tab.label}: file connection closed`);
        });
        const sftp = await openSftp(client).catch((err: Error) => {
          client.end();
          throw new Error(`SFTP is not available on this server (${err.message})`);
        });
        this.log.write('sftp', `${tab.label}: file connection open`);
        return { client, fs: new RemoteFs(sftp) };
      })();
      tab.fs = opening;
      opening.catch((err: Error) => {
        if (tab.fs === opening) tab.fs = undefined;
        this.log.write('sftp', `${tab.label}: ${err.message}`);
      });
    }
    return tab.fs.then((f) => f.fs);
  }

  /** For tests: the connection used for files, to check it is not the terminal's. */
  async fileClient(tabId: string): Promise<Client | undefined> {
    return (await this.tabs.get(tabId)?.fs)?.client;
  }

  terminalClient(tabId: string): Client | undefined {
    return this.tabs.get(tabId)?.shell.client;
  }
}
