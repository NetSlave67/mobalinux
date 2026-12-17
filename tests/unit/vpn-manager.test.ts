import { describe, expect, it, vi } from 'vitest';
import { VpnManager, type Launcher, type Tunnel } from '../../src/main/vpn/manager';
import type { VpnProfile, VpnStatus } from '../../src/shared/types';

const profile: VpnProfile = { id: 'v1', name: 'office', kind: 'wireguard', configPath: '/x' };

function fakeTunnel() {
  let exit: ((err?: Error) => void) | undefined;
  const tunnel: Tunnel = { onExit: (cb) => (exit = cb), stop: vi.fn(async () => undefined) };
  return { tunnel, die: (err?: Error) => exit?.(err) };
}

function setup(launch: Launcher) {
  let port = 40000;
  const mgr = new VpnManager(
    { wireguard: launch, openvpn: launch, l2tp: launch },
    async () => ++port,
  );
  const events: VpnStatus[] = [];
  mgr.on('status', (s) => events.push(s));
  return { mgr, events };
}

describe('VpnManager', () => {
  it('brings a tunnel up and reports its port', async () => {
    const t = fakeTunnel();
    const launch = vi.fn(async () => t.tunnel);
    const { mgr, events } = setup(launch);
    expect(await mgr.up(profile)).toBe(40001);
    expect(launch).toHaveBeenCalledWith(profile, 40001);
    expect(events.map((e) => e.state)).toEqual(['connecting', 'up']);
    expect(mgr.status()).toEqual([{ id: 'v1', state: 'up', port: 40001 }]);
  });

  it('is idempotent and dedupes concurrent ups', async () => {
    const t = fakeTunnel();
    const launch = vi.fn(async () => t.tunnel);
    const { mgr } = setup(launch);
    const ports = await Promise.all([mgr.up(profile), mgr.up(profile), mgr.up(profile)]);
    expect(new Set(ports).size).toBe(1);
    expect(await mgr.up(profile)).toBe(ports[0]);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('reports launch failures and allows a retry', async () => {
    const t = fakeTunnel();
    const launch = vi
      .fn<Launcher>()
      .mockRejectedValueOnce(new Error('no binary'))
      .mockResolvedValue(t.tunnel);
    const { mgr } = setup(launch);
    await expect(mgr.up(profile)).rejects.toThrow('no binary');
    expect(mgr.status('v1')[0]).toMatchObject({ state: 'error', error: 'no binary' });
    await expect(mgr.up(profile)).resolves.toBeGreaterThan(0);
  });

  it('stops the tunnel on down', async () => {
    const t = fakeTunnel();
    const { mgr, events } = setup(async () => t.tunnel);
    await mgr.up(profile);
    await mgr.down('v1');
    expect(t.tunnel.stop).toHaveBeenCalledOnce();
    expect(events.at(-1)).toEqual({ id: 'v1', state: 'down' });
    await mgr.down('unknown');
  });

  it('marks a tunnel that dies on its own as error', async () => {
    const t = fakeTunnel();
    const { mgr, events } = setup(async () => t.tunnel);
    await mgr.up(profile);
    t.die(new Error('wireproxy exited (1)'));
    expect(events.at(-1)).toMatchObject({ state: 'error', error: 'wireproxy exited (1)' });
  });

  it('ignores exit events after an intentional down', async () => {
    const t = fakeTunnel();
    const { mgr, events } = setup(async () => t.tunnel);
    await mgr.up(profile);
    await mgr.down('v1');
    const count = events.length;
    t.die(new Error('killed'));
    expect(events).toHaveLength(count);
  });

  it('downAll stops every tunnel', async () => {
    const a = fakeTunnel();
    const b = fakeTunnel();
    const launch = vi
      .fn<Launcher>()
      .mockResolvedValueOnce(a.tunnel)
      .mockResolvedValueOnce(b.tunnel);
    const { mgr } = setup(launch);
    await mgr.up(profile);
    await mgr.up({ ...profile, id: 'v2', kind: 'openvpn' });
    await mgr.downAll();
    expect(a.tunnel.stop).toHaveBeenCalled();
    expect(b.tunnel.stop).toHaveBeenCalled();
  });
});
