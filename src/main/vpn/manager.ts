import { EventEmitter } from 'node:events';
import type { VpnKind, VpnProfile, VpnStatus } from '../../shared/types';
import { freePort } from './process';

export interface Tunnel {
  /** Exits early if the tunnel dies on its own. */
  onExit(cb: (err?: Error) => void): void;
  stop(): Promise<void>;
  /** Where to ask for a terminal inside the tunnel (see ns-shell), if it has one. */
  shellSocket?: string;
  /** Why it has none, if it could have. */
  shellError?: string;
}

/** Starts a tunnel that exposes a SOCKS5 proxy on 127.0.0.1:port. */
export type Launcher = (profile: VpnProfile, port: number) => Promise<Tunnel>;

interface Entry {
  status: VpnStatus;
  tunnel?: Tunnel;
  pending?: Promise<number>;
}

export class VpnManager extends EventEmitter<{ status: [VpnStatus] }> {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly launchers: Record<VpnKind, Launcher>,
    private readonly pickPort: () => Promise<number> = freePort,
  ) {
    super();
  }

  status(id?: string): VpnStatus[] {
    const all = [...this.entries.values()].map((e) => ({ ...e.status }));
    return id ? all.filter((s) => s.id === id) : all;
  }

  /** Brings the tunnel up (once) and returns its local SOCKS port. */
  up(profile: VpnProfile): Promise<number> {
    const entry = this.entries.get(profile.id);
    if (entry?.status.state === 'up' && entry.status.port)
      return Promise.resolve(entry.status.port);
    if (entry?.pending) return entry.pending;

    const next: Entry = { status: { id: profile.id, state: 'connecting' } };
    this.entries.set(profile.id, next);
    this.emitStatus(next);

    next.pending = (async () => {
      try {
        const port = await this.pickPort();
        const tunnel = await this.launchers[profile.kind](profile, port);
        next.tunnel = tunnel;
        next.status = { id: profile.id, state: 'up', port };
        tunnel.onExit((err) => {
          if (this.entries.get(profile.id) !== next || next.status.state !== 'up') return;
          next.tunnel = undefined;
          next.status = err
            ? { id: profile.id, state: 'error', error: err.message }
            : { id: profile.id, state: 'down' };
          this.emitStatus(next);
        });
        this.emitStatus(next);
        return port;
      } catch (err) {
        next.status = { id: profile.id, state: 'error', error: (err as Error).message };
        this.emitStatus(next);
        throw err;
      } finally {
        next.pending = undefined;
      }
    })();
    return next.pending;
  }

  /** The terminal socket of a tunnel that is up. */
  shellSocket(id: string): string | undefined {
    return this.entries.get(id)?.tunnel?.shellSocket;
  }

  /** Why a tunnel that is up has no terminal socket. */
  shellError(id: string): string | undefined {
    return this.entries.get(id)?.tunnel?.shellError;
  }

  async down(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    await entry.pending?.catch(() => undefined);
    entry.status = { id, state: 'down' };
    const tunnel = entry.tunnel;
    entry.tunnel = undefined;
    this.emitStatus(entry);
    await tunnel?.stop();
  }

  async downAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.down(id)));
  }

  private emitStatus(entry: Entry): void {
    this.emit('status', { ...entry.status });
  }
}
