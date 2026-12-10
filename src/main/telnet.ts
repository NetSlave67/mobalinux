// Telnet client (RFC 854) with the options real devices care about: echo, suppress
// go-ahead, terminal type and window size. Routed through a VPN SOCKS port when needed.
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import type { Session } from '../shared/types';
import { socksSocket } from './ssh';

export const IAC = 255;
export const DONT = 254;
export const DO = 253;
export const WONT = 252;
export const WILL = 251;
export const SB = 250;
export const SE = 240;
export const OPT = { ECHO: 1, SGA: 3, TTYPE: 24, NAWS: 31 } as const;

/** Options we agree to enable on our side when the server asks (DO). */
const LOCAL = new Set<number>([OPT.TTYPE, OPT.NAWS, OPT.SGA]);
/** Options we accept the server enabling (WILL). */
const REMOTE = new Set<number>([OPT.ECHO, OPT.SGA]);

export interface ParseResult {
  /** Plain bytes for the terminal. */
  data: Buffer;
  /** Negotiation replies to send back. */
  replies: Buffer[];
}

export class TelnetParser {
  private state: 'data' | 'iac' | 'cmd' | 'sb' | 'sb-iac' = 'data';
  private cmd = 0;
  private sb: number[] = [];
  private local = new Set<number>();
  private remote = new Set<number>();

  constructor(
    private readonly termType = 'XTERM-256COLOR',
    private size: { cols: number; rows: number } = { cols: 80, rows: 24 },
  ) {}

  feed(chunk: Buffer): ParseResult {
    const data: number[] = [];
    const replies: Buffer[] = [];
    for (const b of chunk) {
      switch (this.state) {
        case 'data':
          if (b === IAC) this.state = 'iac';
          else data.push(b);
          break;
        case 'iac':
          if (b === IAC) {
            data.push(IAC);
            this.state = 'data';
          } else if (b === DO || b === DONT || b === WILL || b === WONT) {
            this.cmd = b;
            this.state = 'cmd';
          } else if (b === SB) {
            this.sb = [];
            this.state = 'sb';
          } else this.state = 'data'; // NOP, GA, etc.
          break;
        case 'cmd':
          replies.push(...this.negotiate(this.cmd, b));
          this.state = 'data';
          break;
        case 'sb':
          if (b === IAC) this.state = 'sb-iac';
          else this.sb.push(b);
          break;
        case 'sb-iac':
          if (b === SE) {
            replies.push(...this.subnegotiate(this.sb));
            this.state = 'data';
          } else {
            if (b === IAC) this.sb.push(IAC);
            this.state = 'sb';
          }
          break;
      }
    }
    return { data: Buffer.from(data), replies };
  }

  private negotiate(cmd: number, opt: number): Buffer[] {
    const send = (verb: number): Buffer => Buffer.from([IAC, verb, opt]);
    if (cmd === DO) {
      if (!LOCAL.has(opt)) return [send(WONT)];
      if (this.local.has(opt)) return []; // already on: don't loop
      this.local.add(opt);
      return opt === OPT.NAWS ? [send(WILL), this.naws()] : [send(WILL)];
    }
    if (cmd === DONT) {
      if (!this.local.delete(opt)) return [];
      return [send(WONT)];
    }
    if (cmd === WILL) {
      if (!REMOTE.has(opt)) return [send(DONT)];
      if (this.remote.has(opt)) return [];
      this.remote.add(opt);
      return [send(DO)];
    }
    // WONT
    if (!this.remote.delete(opt)) return [];
    return [send(DONT)];
  }

  private subnegotiate(sb: number[]): Buffer[] {
    // TTYPE SEND -> TTYPE IS <type>
    if (sb[0] === OPT.TTYPE && sb[1] === 1) {
      return [
        Buffer.concat([
          Buffer.from([IAC, SB, OPT.TTYPE, 0]),
          Buffer.from(this.termType, 'ascii'),
          Buffer.from([IAC, SE]),
        ]),
      ];
    }
    return [];
  }

  /** Window size subnegotiation; 255 bytes in the size must be doubled. */
  naws(): Buffer {
    const { cols, rows } = this.size;
    const bytes = [cols >> 8, cols & 255, rows >> 8, rows & 255].flatMap((x) =>
      x === IAC ? [IAC, IAC] : [x],
    );
    return Buffer.from([IAC, SB, OPT.NAWS, ...bytes, IAC, SE]);
  }

  /** Records a new size; returns the update to send, if the server asked for sizes. */
  resize(cols: number, rows: number): Buffer | undefined {
    this.size = { cols, rows };
    return this.local.has(OPT.NAWS) ? this.naws() : undefined;
  }

  get serverEchoes(): boolean {
    return this.remote.has(OPT.ECHO);
  }
}

/** Escapes outgoing keystrokes: IAC doubled, Enter sent as CR LF (NVT newline). */
export function encodeInput(text: string): Buffer {
  const bytes = Buffer.from(text.replace(/\r(?!\n)/g, '\r\n'), 'utf8');
  const out: number[] = [];
  for (const b of bytes) out.push(...(b === IAC ? [IAC, IAC] : [b]));
  return Buffer.from(out);
}

/**
 * Logs in on the user's behalf once: answers the first login prompt with the username and
 * the first password prompt with the saved password.
 */
export class AutoLogin {
  private tail = '';
  private sentUser = false;
  private sentPassword = false;

  constructor(
    private readonly username?: string,
    private readonly password?: string,
  ) {}

  /** Returns what to type in response to new output, if anything. */
  check(text: string): string | undefined {
    if ((this.sentUser || !this.username) && (this.sentPassword || !this.password)) return;
    this.tail = (this.tail + text).slice(-200);
    const line = this.tail.split(/\r?\n/).pop() ?? '';
    if (this.username && !this.sentUser && /(login|user ?name|user)\s*:\s*$/i.test(line)) {
      this.sentUser = true;
      this.tail = '';
      return `${this.username}\r`;
    }
    if (this.password && !this.sentPassword && /password\s*:\s*$/i.test(line)) {
      this.sentPassword = true;
      this.tail = '';
      return `${this.password}\r`;
    }
    return undefined;
  }
}

export interface TelnetEvents {
  data(text: string): void;
  close(reason: string): void;
}

export class TelnetConnection {
  private parser: TelnetParser;
  private decoder = new StringDecoder('utf8');
  private closedByUser = false;
  private lastError?: Error;

  private constructor(
    private readonly socket: net.Socket,
    size: { cols: number; rows: number },
    autoLogin: AutoLogin,
    events: TelnetEvents,
  ) {
    this.parser = new TelnetParser('XTERM-256COLOR', size);
    socket.on('data', (chunk: Buffer) => {
      const { data, replies } = this.parser.feed(chunk);
      for (const r of replies) socket.write(r);
      if (!data.length) return;
      const text = this.decoder.write(data);
      events.data(text);
      const answer = autoLogin.check(text);
      if (answer) this.write(answer);
    });
    socket.on('error', (err) => (this.lastError = err));
    socket.on('close', () => {
      const code = (this.lastError as NodeJS.ErrnoException | undefined)?.code;
      events.close(
        this.closedByUser
          ? 'Disconnected'
          : code === 'ECONNRESET'
            ? 'Connection reset by the device'
            : this.lastError
              ? this.lastError.message
              : 'Connection closed by the device',
      );
    });
  }

  static async open(
    session: Session,
    opts: { password?: string; proxyPort?: number; size: { cols: number; rows: number } },
    events: TelnetEvents,
  ): Promise<TelnetConnection> {
    const host = session.host!;
    const port = session.port ?? 23;
    const socket = opts.proxyPort
      ? await socksSocket(opts.proxyPort, host, port)
      : await new Promise<net.Socket>((resolve, reject) => {
          const s = net.connect({ host, port, timeout: 15_000 });
          s.once('connect', () => (s.setTimeout(0), resolve(s)));
          s.once('timeout', () => (s.destroy(), reject(new Error('Connection timed out'))));
          s.once('error', reject);
        });
    socket.setKeepAlive(true, 30_000);
    socket.setNoDelay(true);
    return new TelnetConnection(
      socket,
      opts.size,
      new AutoLogin(session.username, opts.password),
      events,
    );
  }

  write(text: string): void {
    this.socket.write(encodeInput(text));
  }

  resize(cols: number, rows: number): void {
    const update = this.parser.resize(cols, rows);
    if (update) this.socket.write(update);
  }

  close(): void {
    this.closedByUser = true;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }
}
