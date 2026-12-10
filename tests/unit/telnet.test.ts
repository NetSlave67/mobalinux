import { describe, expect, it } from 'vitest';
import {
  AutoLogin,
  DO,
  DONT,
  encodeInput,
  IAC,
  OPT,
  SB,
  SE,
  TelnetParser,
  WILL,
  WONT,
} from '../../src/main/telnet';

const b = (...bytes: number[]) => Buffer.from(bytes);
const flat = (bufs: Buffer[]) => [...Buffer.concat(bufs)];

describe('TelnetParser', () => {
  it('passes plain data through', () => {
    const r = new TelnetParser().feed(Buffer.from('hello'));
    expect(r.data.toString()).toBe('hello');
    expect(r.replies).toEqual([]);
  });

  it('agrees to terminal type, window size and suppress-go-ahead', () => {
    const p = new TelnetParser('XTERM-256COLOR', { cols: 120, rows: 40 });
    expect(flat(p.feed(b(IAC, DO, OPT.TTYPE)).replies)).toEqual([IAC, WILL, OPT.TTYPE]);
    expect(flat(p.feed(b(IAC, DO, OPT.SGA)).replies)).toEqual([IAC, WILL, OPT.SGA]);
    expect(flat(p.feed(b(IAC, DO, OPT.NAWS)).replies)).toEqual([
      ...[IAC, WILL, OPT.NAWS],
      ...[IAC, SB, OPT.NAWS, 0, 120, 0, 40, IAC, SE],
    ]);
  });

  it('answers TTYPE SEND with the terminal type', () => {
    const p = new TelnetParser('XTERM-256COLOR');
    const reply = flat(p.feed(b(IAC, SB, OPT.TTYPE, 1, IAC, SE)).replies);
    expect(reply).toEqual([IAC, SB, OPT.TTYPE, 0, ...Buffer.from('XTERM-256COLOR'), IAC, SE]);
  });

  it('lets the server echo, and refuses options it does not know', () => {
    const p = new TelnetParser();
    expect(flat(p.feed(b(IAC, WILL, OPT.ECHO)).replies)).toEqual([IAC, DO, OPT.ECHO]);
    expect(p.serverEchoes).toBe(true);
    expect(flat(p.feed(b(IAC, DO, 39)).replies)).toEqual([IAC, WONT, 39]);
    expect(flat(p.feed(b(IAC, WILL, 39)).replies)).toEqual([IAC, DONT, 39]);
  });

  it('does not answer repeated requests (no negotiation loops)', () => {
    const p = new TelnetParser();
    p.feed(b(IAC, WILL, OPT.ECHO));
    expect(p.feed(b(IAC, WILL, OPT.ECHO)).replies).toEqual([]);
    expect(flat(p.feed(b(IAC, WONT, OPT.ECHO)).replies)).toEqual([IAC, DONT, OPT.ECHO]);
    expect(p.feed(b(IAC, WONT, OPT.ECHO)).replies).toEqual([]);
    expect(p.feed(b(IAC, DONT, OPT.NAWS)).replies).toEqual([]);
  });

  it('unescapes IAC IAC and drops other commands from the data', () => {
    const r = new TelnetParser().feed(b(65, IAC, IAC, 66, IAC, 241, 67));
    expect([...r.data]).toEqual([65, IAC, 66, 67]);
  });

  it('handles sequences split across packets', () => {
    const p = new TelnetParser();
    expect(p.feed(b(72, IAC)).data.toString()).toBe('H');
    expect(p.feed(b(DO)).replies).toEqual([]);
    expect(flat(p.feed(b(OPT.TTYPE, 105)).replies)).toEqual([IAC, WILL, OPT.TTYPE]);
    expect(p.feed(b(IAC, SB, OPT.TTYPE)).replies).toEqual([]);
    expect(p.feed(b(1, IAC)).replies).toEqual([]);
    expect(p.feed(b(SE)).replies).toHaveLength(1);
  });

  it('sends size updates only after the server asked for them, escaping 255', () => {
    const p = new TelnetParser();
    expect(p.resize(100, 30)).toBeUndefined();
    p.feed(b(IAC, DO, OPT.NAWS));
    expect([...p.resize(255, 30)!]).toEqual([IAC, SB, OPT.NAWS, 0, IAC, IAC, 0, 30, IAC, SE]);
  });
});

describe('encodeInput', () => {
  it('sends Enter as CR LF and doubles IAC bytes', () => {
    expect(encodeInput('show run\r').toString()).toBe('show run\r\n');
    expect(encodeInput('a\r\nb').toString()).toBe('a\r\nb');
    expect([...encodeInput('ÿ')]).toEqual([0xc3, 0xbf]); // UTF-8, no raw 255
  });
});

describe('AutoLogin', () => {
  it('answers the username and password prompts once each', () => {
    const a = new AutoLogin('noc', 's3cret');
    expect(a.check('User Access Verification\r\n\r\nUsername: ')).toBe('noc\r');
    expect(a.check('\r\nPassword: ')).toBe('s3cret\r');
    expect(a.check('\r\n% Login invalid\r\n\r\nUsername: ')).toBeUndefined();
    expect(a.check('Password:')).toBeUndefined();
  });

  it('recognises common prompt styles across chunks', () => {
    expect(new AutoLogin('u').check('router login: ')).toBe('u\r');
    const a = new AutoLogin('u');
    expect(a.check('User Na')).toBeUndefined();
    expect(a.check('me:')).toBe('u\r');
  });

  it('ignores prompts that are not at the end of the output', () => {
    expect(new AutoLogin('u').check('Last login: Tue 10:00 from 10.0.0.1\r\n$ ')).toBeUndefined();
  });

  it('does nothing without credentials', () => {
    expect(new AutoLogin().check('Username: ')).toBeUndefined();
    expect(new AutoLogin(undefined, 'pw').check('Username: ')).toBeUndefined();
    expect(new AutoLogin(undefined, 'pw').check('Password: ')).toBe('pw\r');
  });
});
