// L2TP, with or without IPsec. Unlike WireGuard and OpenVPN this needs root: pppd must open
// /dev/ppp, and IPsec runs in the kernel. So connecting asks for the admin password once
// (pkexec), and a root helper runs strongSwan, xl2tpd and pppd inside a private network
// namespace that reaches the internet through slirp4netns. The host's routes, interfaces
// and firewall never change; the only way into the tunnel is the SOCKS port on 127.0.0.1,
// exactly as for OpenVPN.
//
// The helper scripts are passed inline (an AppImage's files are on a FUSE mount root can't
// read), and the SOCKS relay inside runs as the user again (setpriv), not as root. The app
// can't signal a root process, so the helper stops when its stdin closes: when the app
// stops the tunnel, or quits or crashes.
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vpnSecretId, type VpnProfile } from '../../shared/types';
import type { Launcher, Tunnel } from './manager';
import { GUEST_IP, GUEST_SOCKS_PORT, hostfwdRequest, slirpCall } from './openvpn';
import { missingError } from '../packages';
import { which } from './process';

/** Where distributions put programs root runs. */
const SBIN = ['/usr/local/sbin', '/usr/sbin', '/sbin', '/usr/local/bin', '/usr/bin', '/bin'];
/** strongSwan's daemon is not on PATH; its place differs per distribution. */
const CHARON = [
  '/usr/lib/strongswan/charon',
  '/usr/lib/ipsec/charon',
  '/usr/libexec/strongswan/charon',
  '/usr/libexec/ipsec/charon',
];

/**
 * Runs as root in the host namespace. Args: inner-script dir uid gid node socks server ipsec
 * charon slirp routes pty. (routes: CIDRs, space-separated, or empty for everything. pty:
 * node-pty's dir, for terminals inside, or empty.) (pkexec clears the environment, so the inner script comes as an argument.)
 */
export const HELPER = `set -u
inner=$1
shift
dir=$1 slirp=$9
exec 3<&0
modprobe -q l2tp_ppp 2>/dev/null || true
unshare --net --mount --pid --fork --kill-child sh -c "$inner" sh "$@" &
ns=$!
own=$(readlink /proc/self/ns/net)
i=0
while [ "$(readlink /proc/$ns/ns/net 2>/dev/null)" = "$own" ] || [ ! -e /proc/$ns ]; do
  i=$((i + 1)); [ $i -gt 100 ] && { echo "ERROR Could not create the network namespace"; exit 1; }
  sleep 0.05
done
"$slirp" --configure --mtu=1500 --disable-host-loopback --api-socket "$dir/slirp.sock" "$ns" tap0 >"$dir/slirp.log" 2>&1 &
sl=$!
i=0
until [ -S "$dir/slirp.sock" ]; do
  i=$((i + 1)); [ $i -gt 100 ] && { echo "ERROR slirp4netns did not start"; kill -KILL $ns; exit 1; }
  sleep 0.05
done
chown "$2" "$dir/slirp.sock"
touch "$dir/net-ready"
echo NET-READY
# The app closes our stdin to stop the tunnel (or by quitting): ask the namespace's first
# process to hang up, then make sure. (unshare itself ignores SIGTERM; SIGKILL on it takes
# its child, and with it the whole namespace, down.)
(
  while read -r _ <&3; do :; done
  kill -TERM $(cat /proc/$ns/task/*/children 2>/dev/null) 2>/dev/null
  i=0
  while kill -0 $ns 2>/dev/null && [ $i -lt 120 ]; do sleep 0.05; i=$((i + 1)); done
  kill -KILL $ns 2>/dev/null
) &
w=$!
wait $ns
code=$?
kill $w $sl 2>/dev/null
exit $code
`;

/** Runs as root inside the new namespaces. Same args as HELPER. */
export const INNER = `set -u
dir=$1 uid=$2 gid=$3 node=$4 socks=$5 server=$6 ipsec=$7 charon=$8 routes=\${10:-} pty=\${11:-}
xl= ch= sk=
alive() { s=$(awk '/^State:/ { print $2 }' "/proc/$1/status" 2>/dev/null); [ -n "$s" ] && [ "$s" != Z ]; }
# Hang up properly, so the server frees the session: xl2tpd tells it and stops pppd, and
# strongSwan deletes the IPsec SA. Leaving (we are the namespace's first process) kills the rest.
stop() {
  trap - TERM INT
  [ -n "$sk" ] && kill "$sk" 2>/dev/null
  if [ -n "$xl" ]; then
    kill "$xl" 2>/dev/null
    i=0
    while alive "$xl" && [ $i -lt 40 ]; do sleep 0.05; i=$((i + 1)); done
  fi
  if [ -n "$ch" ]; then
    STRONGSWAN_CONF="$dir/strongswan.conf" swanctl --terminate --ike moba --timeout 2 >/dev/null 2>&1
    kill "$ch" 2>/dev/null
  fi
}
fail() { echo "ERROR $1"; for f in charon.log xl2tpd.log pppd.log; do [ -s "$dir/$f" ] && tail -n 6 "$dir/$f" | sed "s/^/  $f: /"; done; stop; exit 1; }
trap 'stop; exit 0' TERM INT
while [ ! -e "$dir/net-ready" ]; do sleep 0.05; done
# A private /run (strongSwan, xl2tpd and pppd keep sockets and pids there). resolv.conf is
# often a link into /run, so find where it points first and put our own file there.
resolv=$(readlink -m /etc/resolv.conf)
# Our work dir is usually under /run too (/run/user/<uid>), which the new /run would hide.
# Keep hold of it through the working directory and bind it back at the same path.
# (--no-canonicalize: mount would otherwise turn "." back into the hidden path.)
cd "$dir" || fail "Could not open the work directory"
mount -t tmpfs tmpfs /run || fail "Could not set up the namespace"
# Our own /proc: the one we inherited shows the host's process ids, not this namespace's.
mount -t proc proc /proc || fail "Could not set up the namespace"
# ping without root, in terminals inside the VPN.
echo "0 2147483647" > /proc/sys/net/ipv4/ping_group_range 2>/dev/null || true
mkdir -p "$dir" && mount --no-canonicalize --bind . "$dir" || fail "Could not set up the namespace"
cd /
mkdir -p /run/xl2tpd "$(dirname "$resolv")"
[ -e "$resolv" ] || touch "$resolv"
mount --bind "$dir/resolv.conf" "$resolv" || fail "Could not set up DNS in the namespace"
if [ -d /etc/ppp ]; then mount --bind "$dir/etc-ppp" /etc/ppp; fi
if [ "$ipsec" = 1 ]; then
  echo "STEP Negotiating IPsec"
  mkdir -p /run/strongswan
  STRONGSWAN_CONF="$dir/strongswan.conf" "$charon" >/dev/null 2>&1 &
  ch=$!
  i=0
  until [ -S /run/charon.vici ] || [ -S /run/strongswan/charon.vici ]; do
    i=$((i + 1)); [ $i -gt 200 ] && fail "strongSwan did not start"
    sleep 0.05
  done
  STRONGSWAN_CONF="$dir/strongswan.conf" swanctl --load-all --file "$dir/swanctl.conf" >/dev/null 2>&1 \\
    || fail "strongSwan rejected the configuration"
  STRONGSWAN_CONF="$dir/strongswan.conf" swanctl --initiate --child l2tp --timeout 30 >>"$dir/charon.log" 2>&1 \\
    || fail "IPsec failed: check the server address and the pre-shared key"
fi
echo "STEP Starting L2TP"
xl2tpd -D -c "$dir/xl2tpd.conf" -C /run/xl2tpd/l2tp-control -p /run/xl2tpd.pid >"$dir/xl2tpd.log" 2>&1 &
xl=$!
i=0
until ip -4 addr show ppp0 2>/dev/null | grep -q inet; do
  i=$((i + 1)); [ $i -gt 600 ] && fail "L2TP/PPP did not come up: check the username and password"
  sleep 0.05
done
ip route add "$server" via 10.0.2.2 dev tap0 2>/dev/null || true
if [ -n "$routes" ]; then
  # Only these networks through the tunnel (and the DNS servers it gave us); the rest goes
  # out through slirp4netns, like the host's own traffic.
  for r in $routes; do ip route replace "$r" dev ppp0 || fail "Could not add the route $r"; done
  for n in $(sed -n 's/^nameserver[[:space:]]*//p' "$dir/etc-ppp/resolv.conf" 2>/dev/null); do
    ip route replace "$n" dev ppp0 2>/dev/null || true
  done
else
  ip route replace default dev ppp0 || fail "Could not route through the tunnel"
fi
[ -s "$dir/etc-ppp/resolv.conf" ] && cat "$dir/etc-ppp/resolv.conf" > /etc/resolv.conf
# The SOCKS server prints READY once it is listening: only then is the tunnel usable.
setpriv --reuid="$uid" --regid="$gid" --clear-groups env ELECTRON_RUN_AS_NODE=1 HOME=/ \\
  "$node" "$socks" ${GUEST_IP} ${GUEST_SOCKS_PORT} "$dir/shell.sock" "$pty" &
sk=$!
# Watch the link: a dropped connection (or a SOCKS server that died) closes the tunnel.
while alive "$sk" && ip link show ppp0 >/dev/null 2>&1; do sleep 0.5; done
alive "$sk" || fail "The SOCKS relay stopped"
fail "The L2TP connection dropped"
`;

/** A value for a pppd options file, inside double quotes. */
export function pppQuote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error('Username and password must be one line');
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function pppOptions(username: string, password: string, dir: string): string {
  return [
    'noauth',
    'refuse-eap',
    'noccp',
    'nodefaultroute',
    'noipdefault',
    'usepeerdns',
    'mtu 1400',
    'mru 1400',
    'lcp-echo-interval 20',
    'lcp-echo-failure 4',
    `name ${pppQuote(username)}`,
    `password ${pppQuote(password)}`,
    `logfile ${dir}/pppd.log`,
    '',
  ].join('\n');
}

export function xl2tpdConf(serverIp: string, dir: string): string {
  return `[global]
port = 1701
access control = no
auth file = ${dir}/l2tp-secrets

[lac moba]
lns = ${serverIp}
pppoptfile = ${dir}/ppp-options
length bit = yes
require authentication = no
autodial = yes
redial = no
`;
}

/** IKEv1 with a pre-shared key, transport mode for L2TP: what MikroTik, Windows and most firewalls offer. */
export function swanctlConf(serverIp: string, psk: string): string {
  return `connections {
  moba {
    version = 1
    remote_addrs = ${serverIp}
    proposals = aes256-sha256-modp2048,aes256-sha1-modp2048,aes128-sha1-modp2048,aes256-sha1-modp1024,aes128-sha1-modp1024,3des-sha1-modp1024,default
    encap = yes
    local {
      auth = psk
    }
    remote {
      auth = psk
    }
    children {
      l2tp {
        mode = transport
        local_ts = dynamic[udp/1701]
        remote_ts = dynamic[udp/1701]
        esp_proposals = aes256-sha256,aes256-sha1,aes128-sha1,3des-sha1,default
        start_action = none
      }
    }
  }
}
secrets {
  ike-moba {
    secret = 0x${Buffer.from(psk, 'utf8').toString('hex')}
  }
}
`;
}

export function strongswanConf(dir: string): string {
  return `charon {
  load_modular = yes
  install_virtual_ip = no
  plugins {
    include /etc/strongswan.d/charon/*.conf
    include /etc/strongswan/strongswan.d/charon/*.conf
  }
  filelog {
    moba {
      path = ${dir}/charon.log
      default = 1
      ike = 1
    }
  }
}
`;
}

/** What pkexec's exit code means. */
export function pkexecError(code: number | null): string | undefined {
  if (code === 126) return 'Connecting was cancelled at the password prompt';
  if (code === 127) {
    return 'Not authorized. If no password prompt appeared, no polkit authentication agent is running.';
  }
  return undefined;
}

export interface L2tpOptions {
  nodePath: string;
  socksScript: string;
  /** A saved secret: the profile's password or pre-shared key. */
  secret(id: string): Promise<string | undefined>;
  log?(message: string): void;
  /** For tests. */
  pkexec?: string;
  addForward?(apiSocket: string, port: number): Promise<void>;
  runtimeDir?: string;
  /** node-pty's directory: terminals inside the VPN. */
  ptyDir?: string;
}

/** What this computer lacks to connect the profile, as an error the app can offer to fix. */
export function l2tpMissing(profile: Pick<VpnProfile, 'ipsec'>): Error | undefined {
  if (!which('pkexec', SBIN)) {
    return new Error('L2TP needs polkit (pkexec), to ask for the admin password.');
  }
  const missing = ['xl2tpd', 'pppd', 'slirp4netns'].filter((t) => !which(t, SBIN));
  const ipsecMissing =
    profile.ipsec && (!CHARON.some((p) => existsSync(p)) || !which('swanctl', SBIN));
  if (ipsecMissing) missing.push('strongSwan');
  if (!missing.length) return undefined;
  return missingError(ipsecMissing ? 'ipsec' : 'l2tp', `L2TP needs ${missing.join(', ')}.`);
}

export function createL2tpLauncher(opts: L2tpOptions): Launcher {
  return async (profile: VpnProfile, port: number): Promise<Tunnel> => {
    const pkexec = opts.pkexec ?? which('pkexec', SBIN);
    const charon = profile.ipsec ? CHARON.find((p) => existsSync(p)) : '';
    if (!opts.pkexec) {
      const missing = l2tpMissing(profile);
      if (missing) throw missing;
    }

    const password = await opts.secret(vpnSecretId(profile.id, 'password'));
    if (!password) throw new Error('Save the password for this L2TP VPN first (edit the VPN)');
    const psk = profile.ipsec ? await opts.secret(vpnSecretId(profile.id, 'psk')) : undefined;
    if (profile.ipsec && !psk)
      throw new Error('Save the pre-shared key for this VPN first (edit the VPN)');

    let serverIp: string;
    try {
      serverIp = (await lookup(profile.server!, { family: 4 })).address;
    } catch {
      throw new Error(`Could not resolve ${profile.server}`);
    }

    // Private to the user (0700); the secrets in it exist only while the tunnel is up.
    const base = opts.runtimeDir ?? process.env.XDG_RUNTIME_DIR ?? tmpdir();
    const dir = mkdtempSync(join(base, 'mobalinux-l2tp-'));
    const write = (name: string, text: string): void =>
      writeFileSync(join(dir, name), text, { mode: 0o600 });
    mkdirSync(join(dir, 'etc-ppp'), { mode: 0o700 });
    write('etc-ppp/options', '');
    write('resolv.conf', 'nameserver 10.0.2.3\n');
    write('l2tp-secrets', '');
    write('ppp-options', pppOptions(profile.username!, password, dir));
    write('xl2tpd.conf', xl2tpdConf(serverIp, dir));
    if (profile.ipsec) {
      write('swanctl.conf', swanctlConf(serverIp, psk!));
      write('strongswan.conf', strongswanConf(dir));
    }

    const args = [
      dir,
      String(process.getuid!()),
      String(process.getgid!()),
      opts.nodePath,
      opts.socksScript,
      serverIp,
      profile.ipsec ? '1' : '0',
      charon || '-',
      which('slirp4netns', SBIN) ?? 'slirp4netns',
      (profile.routes ?? []).join(' '),
      opts.ptyDir ?? '',
    ];
    const child = spawn(pkexec!, ['/bin/sh', '-c', HELPER, 'sh', INNER, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output = new Promise((r) => child.stdout.once('end', r));
    // 'exit' can come before the last output (the ERROR line) is read: wait for it, briefly,
    // as a process the helper left behind may hold the pipe open.
    const exited = new Promise<number | null>((r) => child.once('exit', r)).then(async (code) => {
      await Promise.race([output, new Promise((r) => setTimeout(r, 500))]);
      return code;
    });
    const cleanup = async (): Promise<void> => {
      child.stdin.end();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
      rmSync(dir, { recursive: true, force: true });
    };

    const addForward = opts.addForward ?? ((api, p) => slirpCall(api, hostfwdRequest(p)));
    let errorText = '';
    /** Anything from the helper means pkexec let it run: its exit codes are then the helper's. */
    let started = false;
    try {
      await new Promise<void>((resolve, reject) => {
        let buffer = '';
        const timer = setTimeout(
          () => reject(new Error('L2TP timed out while connecting')),
          120_000,
        );
        const done = (err?: Error): void => {
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
        child.stdout.on('data', (d: Buffer) => {
          buffer += d.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop()!;
          started = true;
          for (const line of lines) {
            if (line === 'NET-READY') {
              addForward(join(dir, 'slirp.sock'), port).catch((e: Error) => done(e));
            } else if (line === 'READY') done();
            else if (line.startsWith('STEP ')) opts.log?.(`${profile.name}: ${line.slice(5)}`);
            else if (line.startsWith('ERROR ')) errorText = line.slice(6);
            else if (errorText && line.startsWith('  '))
              opts.log?.(`${profile.name}: ${line.trim()}`);
          }
        });
        child.stderr.on('data', (d: Buffer) =>
          opts.log?.(`${profile.name}: ${d.toString().trim()}`),
        );
        void exited.then((code) =>
          done(
            new Error(
              errorText || (!started && pkexecError(code)) || `L2TP helper exited (${code})`,
            ),
          ),
        );
      });
    } catch (err) {
      await cleanup();
      throw err;
    }

    return {
      onExit: (cb) =>
        void exited.then((code) =>
          cb(code ? new Error(errorText || `L2TP tunnel closed (${code})`) : undefined),
        ),
      stop: cleanup,
      shellSocket: opts.ptyDir ? join(dir, 'shell.sock') : undefined,
    };
  };
}
