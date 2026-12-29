// Installs the system packages a feature needs (FreeRDP, OpenVPN, L2TP...) when the user
// asks: the error that says something is missing carries a marker the UI turns into an
// Install button, which runs the distribution's package manager through pkexec. Nothing is
// installed without that click, and the command is shown first.
import { spawn } from 'node:child_process';
import { INSTALL_MARKER } from '../shared/install';
import type { InstallPlan } from '../shared/types';
import { which } from './vpn/process';

export type Feature = 'rdp' | 'openvpn' | 'wireguard' | 'l2tp' | 'ipsec' | 'keyring';
export type Manager = 'apt' | 'pacman' | 'dnf' | 'zypper';

const SBIN = ['/usr/local/sbin', '/usr/sbin', '/sbin', '/usr/bin', '/bin'];

export const FEATURE_NAMES: Record<Feature, string> = {
  rdp: 'FreeRDP 3 (RDP sessions)',
  openvpn: 'OpenVPN tunnels',
  wireguard: 'WireGuard tunnels with terminals',
  l2tp: 'L2TP tunnels',
  ipsec: 'L2TP/IPsec (strongSwan)',
  keyring: 'saved passwords (secret-tool)',
};

export const PACKAGES: Record<Feature, Record<Manager, string[]>> = {
  rdp: {
    apt: ['freerdp3-x11'],
    pacman: ['freerdp'],
    dnf: ['freerdp'],
    zypper: ['freerdp'],
  },
  openvpn: {
    apt: ['openvpn', 'slirp4netns', 'uidmap'],
    pacman: ['openvpn', 'slirp4netns'],
    dnf: ['openvpn', 'slirp4netns'],
    zypper: ['openvpn', 'slirp4netns'],
  },
  wireguard: {
    apt: ['wireguard-tools', 'slirp4netns', 'uidmap'],
    pacman: ['wireguard-tools', 'slirp4netns'],
    dnf: ['wireguard-tools', 'slirp4netns'],
    zypper: ['wireguard-tools', 'slirp4netns'],
  },
  l2tp: {
    apt: ['xl2tpd', 'ppp', 'slirp4netns'],
    pacman: ['xl2tpd', 'ppp', 'slirp4netns'],
    dnf: ['xl2tpd', 'ppp', 'slirp4netns'],
    zypper: ['xl2tpd', 'ppp', 'slirp4netns'],
  },
  ipsec: {
    apt: ['strongswan-swanctl', 'strongswan-charon'],
    pacman: ['strongswan'],
    dnf: ['strongswan'],
    zypper: ['strongswan'],
  },
  keyring: {
    apt: ['libsecret-tools'],
    pacman: ['libsecret'],
    dnf: ['libsecret'],
    zypper: ['libsecret-tools'],
  },
};

/** Runs as root. Args: the packages. pkexec clears the environment, so set what's needed. */
export const SCRIPTS: Record<Manager, string> = {
  // A stale package list is the usual reason a package "can't be located": refresh and retry.
  apt: `export DEBIAN_FRONTEND=noninteractive
apt-get install -y --no-install-recommends "$@" || { apt-get update && apt-get install -y --no-install-recommends "$@"; }`,
  // -S only, never -Sy: a partial upgrade can break an Arch system.
  pacman: 'pacman -S --needed --noconfirm "$@"',
  dnf: 'dnf install -y "$@"',
  zypper: 'zypper --non-interactive install "$@"',
};

const COMMANDS: Record<Manager, string> = {
  apt: 'sudo apt install',
  pacman: 'sudo pacman -S --needed',
  dnf: 'sudo dnf install',
  zypper: 'sudo zypper install',
};

const BINARIES: Record<Manager, string> = {
  apt: 'apt-get',
  pacman: 'pacman',
  dnf: 'dnf',
  zypper: 'zypper',
};

/** apt, dnf, pacman and zypper's ways of saying a package doesn't exist. */
const UNAVAILABLE =
  /(?:Unable to locate package|No match for argument:|target not found:|No provider of ')\s*'?([\w.+-]+)/;

const NOTES: Record<string, string> = {
  'freerdp3-x11':
    'Debian 12 has it in bookworm-backports; Ubuntu 22.04 has no FreeRDP 3 (use 24.04 or the Flatpak).',
  xl2tpd: 'Some distributions (such as current Fedora) no longer package xl2tpd.',
};

export function detectManager(find = (cmd: string) => which(cmd, SBIN)): Manager | undefined {
  return (Object.keys(BINARIES) as Manager[]).find((m) => find(BINARIES[m]));
}

/** An error for a missing tool that the UI can offer to install. */
export function missingError(feature: Feature, message: string): Error {
  return new Error(`${message} [install:${feature}]`);
}

/** The feature a missing-tool error is about, from its message (it crosses IPC as text). */
export function missingFeature(message: string): Feature | undefined {
  const f = INSTALL_MARKER.exec(message)?.[1];
  return f && Object.hasOwn(PACKAGES, f) ? (f as Feature) : undefined;
}

export function installPlan(
  features: Feature[],
  /** null: none found. */
  manager: Manager | null = detectManager() ?? null,
  pkexec: string | null = which('pkexec', SBIN) ?? null,
): InstallPlan {
  const name = features.map((f) => FEATURE_NAMES[f]).join(' and ');
  const base = { feature: features[0]!, name };
  if (!manager) {
    return {
      ...base,
      manual: 'No supported package manager (apt, pacman, dnf, zypper) was found.',
    };
  }
  const packages = [...new Set(features.flatMap((f) => PACKAGES[f][manager]))];
  const command = `${COMMANDS[manager]} ${packages.join(' ')}`;
  if (!pkexec) return { ...base, manual: `polkit (pkexec) is not installed. Run: ${command}` };
  return { ...base, command };
}

/** Features installed together: L2TP/IPsec needs the L2TP tools as well. */
export function bundle(feature: Feature): Feature[] {
  return feature === 'ipsec' ? ['l2tp', 'ipsec'] : [feature];
}

export interface InstallOptions {
  manager?: Manager;
  pkexec?: string;
  log?(line: string): void;
}

/** Installs with the admin password prompt. Resolves with the output; rejects with its tail. */
export function install(features: Feature[], opts: InstallOptions = {}): Promise<string> {
  const manager = opts.manager ?? detectManager();
  const pkexec = opts.pkexec ?? which('pkexec', SBIN);
  if (!manager || !pkexec) {
    return Promise.reject(new Error(installPlan(features, manager ?? null, pkexec ?? null).manual));
  }
  const packages = [...new Set(features.flatMap((f) => PACKAGES[f][manager]))];
  return new Promise((resolve, reject) => {
    const child = spawn(pkexec, ['/bin/sh', '-c', SCRIPTS[manager], 'sh', ...packages], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (d: Buffer): void => {
      output += d.toString();
      for (const line of d.toString().split('\n')) if (line.trim()) opts.log?.(line.trim());
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve(output);
      if (code === 126) return reject(new Error('Installing was cancelled at the password prompt'));
      if (code === 127 && !output.trim()) {
        return reject(
          new Error('Not authorized. If no password prompt appeared, no polkit agent is running.'),
        );
      }
      const unavailable = UNAVAILABLE.exec(output)?.[1];
      if (unavailable) {
        const note = NOTES[unavailable] ? ` ${NOTES[unavailable]}` : '';
        return reject(
          new Error(
            `${unavailable} is not available for this version of your distribution.${note}`,
          ),
        );
      }
      const tail = output.trim().split('\n').slice(-4).join('\n');
      reject(new Error(`Installing failed (${code})${tail ? `:\n${tail}` : ''}`));
    });
  });
}
