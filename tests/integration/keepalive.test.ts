// Bad links: the terminal must ride out long silences and only give up on a server that
// used to answer and then went quiet for the whole limit.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SshTabs } from '../../src/main/ssh-tabs';
import type { Session } from '../../src/shared/types';
import { startFlakyLink, type FlakyLink } from '../helpers/flaky-link';
import { startSshServer, type TestSshServer } from '../helpers/ssh-server';

const keepalive = { every: 50, stallAfter: 150, deadAfter: 1500 };
let server: TestSshServer;
let link: FlakyLink;
let tabs: SshTabs;
let output: string;
let exits: string[];
let stalls: boolean[];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check: () => boolean, ms = 5000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await sleep(20);
  }
};

beforeAll(async () => {
  server = await startSshServer({ banner: 'ready\r\n' });
  delete process.env.SSH_AUTH_SOCK;
});
afterAll(() => server.close());

beforeEach(async () => {
  link = await startFlakyLink(server.port);
  output = '';
  exits = [];
  stalls = [];
  const session: Session = {
    id: 's1',
    name: 'router',
    protocol: 'ssh',
    host: '127.0.0.1',
    port: link.port,
    username: 'admin',
  };
  // Fresh arrays per test, so a tab closed after the last test can't report into this one.
  const mine = { exits, stalls };
  tabs = new SshTabs(
    async () => ({ session, opts: { onNewHostKey: () => undefined, keepalive } }),
    {
      data: (_id, t) => (output += t),
      exit: (_id, reason) => mine.exits.push(reason),
      stall: (_id, stalled) => mine.stalls.push(stalled),
    },
  );
});

afterEach(async () => {
  tabs.closeAll();
  await link.close();
  await waitFor(() => server.connections === 0);
});

describe('keepalive on a bad link', () => {
  it('rides out a silence far longer than a few missed pings, then carries on', async () => {
    const id = await tabs.open('s1', { cols: 80, rows: 24 });
    await sleep(300); // a few pings answered
    link.freeze();
    await waitFor(() => stalls.includes(true));
    await sleep(800); // 16 missed pings
    link.thaw();
    await waitFor(() => stalls.at(-1) === false);
    tabs.write(id, 'still here');
    await waitFor(() => output.includes('still here'));
    expect(exits).toEqual([]);
  });

  it('gives up on a server that stays silent for the whole limit', async () => {
    await tabs.open('s1', { cols: 80, rows: 24 });
    await sleep(300);
    link.freeze();
    await waitFor(() => exits.length > 0, 4000);
    expect(exits[0]).toMatch(/No reply from the server/);
  });

  it('never hangs up on a server that does not answer pings at all', async () => {
    const id = await tabs.open('s1', { cols: 80, rows: 24 });
    link.freeze(); // before the first ping: no answer is ever heard
    await sleep(keepalive.deadAfter + 700);
    expect(exits).toEqual([]);
    expect(stalls).toEqual([]);
    link.thaw();
    tabs.write(id, 'hello');
    await waitFor(() => output.includes('hello'));
  });
});
