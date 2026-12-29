# Architecture

```
src/
  shared/     types and validation used by both processes
  main/       Electron main process: store, SSH, SFTP, RDP, VPN, IPC
    vpn/      tunnel manager, WireGuard, OpenVPN and L2TP launchers, SOCKS5 server
  preload/    the window.moba bridge (contextIsolation, sandboxed)
  renderer/   UI: sidebar, tabs, forms. Plain TypeScript, no framework.
tests/
  unit/         pure logic and launchers with fake binaries
  integration/  real SSH handshakes, SOCKS tunnelling
  e2e/          Playwright driving the built Electron app
```

## VPN isolation

Every tunnel ends in a SOCKS5 proxy on `127.0.0.1:<random port>`. Sessions that belong to
a VPN connect through that proxy; nothing else on the machine can see the tunnel.

```
                 ┌────────────────────────── MobaLinux ─────────────────────────┐
 SSH tab ──ssh2──┤                                                              │
 Web tab ─proxy──┤──► 127.0.0.1:port (SOCKS5) ──► tunnel ──► site network       │
 RDP ──/proxy:───┤                                                              │
                 └──────────────────────────────────────────────────────────────┘
 Host routing table, DNS, other apps: unchanged
```

**OpenVPN** and **WireGuard** need an interface of their own, so they run inside a rootless
namespace (`src/main/vpn/netns.ts`):

1. `unshare --user --map-root-user --net --mount --pid` creates an empty network namespace
   where OpenVPN is root.
2. `slirp4netns` gives that namespace outbound connectivity in userspace (to reach the VPN
   server) and forwards `127.0.0.1:<port>` on the host to the namespace.
3. OpenVPN connects and installs its routes inside the namespace only. Pushed DNS servers
   go into a bind-mounted `/etc/resolv.conf` that only the namespace sees.
   WireGuard: the namespace's root may create a kernel `wg0` there. The config is read in
   the app (`Address`, `DNS`, `MTU` taken out; `PostUp` and other scripts are never run),
   loaded with `wg setconf` (endpoint names are looked up through slirp's DNS), and the
   copy with the private key is deleted. Like wg-quick, the tunnel's own UDP packets carry
   a fwmark that skips its routes (table 51820), so a `0.0.0.0/0` peer works. The UDP
   socket belongs to the namespace, so it leaves through slirp4netns: the host's own
   WireGuard, routes and interfaces are untouched.
4. A small SOCKS5 server (`src/main/vpn/socks-server.ts`, run with Electron's bundled
   Node) listens inside the namespace, on slirp's address only (not on the VPN's, where
   the far side could use it as a proxy). DNS lookups and connections happen there.
5. The same process starts terminals inside the namespace (`src/main/vpn/ns-shell.ts`):
   the app asks over a Unix socket in the tunnel's 0700 work dir (Unix sockets work across
   network namespaces), and it spawns the user's shell in a pseudo-terminal with node-pty.
   Nothing new listens on the network and no further password is needed.

**Routes.** By default everything from inside the namespace goes through the tunnel
(OpenVPN: whatever the server pushes; WireGuard: the peers' `AllowedIPs`). With "only these networks", L2TP adds those routes
via `ppp0` (plus the DNS servers the VPN gave) and keeps the default route via slirp;
OpenVPN gets `--route` for each and ignores a pushed `redirect-gateway`; WireGuard routes
those instead of `AllowedIPs` (which still decide what the peer may send).

**WireGuard without the kernel.** Where `wg` is missing or the kernel has no WireGuard (or
its module isn't loaded: a user namespace can't load modules), WireGuard falls back to
[wireproxy](https://github.com/pufferffish/wireproxy), a userspace client with a SOCKS5
server, bundled in release builds. Browser tabs and sessions work; a terminal explains
what is missing and offers to install it.

When MobaLinux exits, the namespace's init process dies and the kernel tears everything
down (`--kill-child`).

**L2TP** (`src/main/vpn/l2tp.ts`) can't run rootless: pppd must open `/dev/ppp` (root only)
and IPsec lives in the kernel. Connecting runs one root helper through `pkexec`:

1. The helper creates a network, mount and PID namespace (a real one, not a user namespace)
   and gives it slirp4netns, exactly as for OpenVPN. The host's interfaces, routes and
   firewall are never touched.
2. Inside, on a private `/run` and `/etc/resolv.conf`: strongSwan's charon (IKEv1 PSK,
   transport mode for UDP 1701) when IPsec is on, then xl2tpd, which starts pppd.
3. Once `ppp0` has an address, the default route in the namespace goes through it and the
   SOCKS5 server starts there as the user again (`setpriv`), not as root. The namespace
   gets its own `/proc`, and `ping_group_range` so `ping` works there without root.

The configs (with the password and PSK) are written by the app into a 0700 directory under
`$XDG_RUNTIME_DIR` and deleted when the tunnel stops. The scripts are passed as arguments
(root can't read an AppImage's FUSE mount, and pkexec clears the environment). The app
can't signal a root process, so the helper watches its stdin: when the app stops the
tunnel, quits or crashes, the pipe closes. The helper then asks the namespace's first
process to hang up (xl2tpd sends the server a disconnect, strongSwan deletes the IPsec SA,
so the server frees the session), and SIGKILLs the namespace if that takes over 6 seconds.
`unshare` ignores SIGTERM, so a plain `kill` on it does nothing. Inside, the first process
watches `ppp0` and closes the tunnel with an error when the connection drops.

### Fail-closed

- Browser partitions for a VPN are pointed at a dead proxy at startup and whenever their
  tunnel goes down, so a page can never load directly.
- SSH and RDP need the tunnel's SOCKS port; if it's gone, the connection fails.

### DNS

Hostnames are resolved on the far side of the tunnel (SOCKS5 with domain names). With
OpenVPN, if the server pushes no DNS, the namespace uses slirp4netns' resolver, which
forwards to the host's resolver. Traffic still goes through the VPN in that case; only the
lookup does not.

## SSH

`ssh2` (pure JS). Auth order: saved password, private key, `SSH_AUTH_SOCK` agent. Host keys
are trusted on first use and pinned in `config.json`; a changed key refuses the connection.

## SFTP

`src/main/ssh-tabs.ts` gives every SSH tab two connections: one for the terminal and one,
opened on first use, for SFTP. They share the session's credentials (a password typed at
the prompt is kept in memory for the tab's lifetime only) and VPN. Some servers and network
devices misbehave on SFTP or limit channels per connection; with separate connections that
can only break the file panel, which reopens its connection on the next action.

Reconnecting a dropped tab reuses its id, so open editors and the file panel keep working.
Connection events and disconnect reasons go to `logs/connections.log` in the data folder.

`src/main/sftp.ts` wraps the SFTP calls:

- Edits overwrite the file in place, so owner and permissions survive. Files over 5 MB or
  containing NUL bytes are refused in the editor and offered as downloads.
- Names from the UI are checked (no `/`, `..`, NUL) before building remote paths.
- Folders are only deleted when empty; symlinks are unlinked, never followed.
- Folder transfers walk the tree first to report progress against the total size, and skip
  symlinked folders (no loops).
- "Open in system editor" downloads to a private temp folder, watches the folder (editors
  often save by rename) and uploads on change. Copies are deleted when the tab closes.

### Your editor

`src/main/editors.ts` detects editors with `which`-style PATH lookups and builds the
command line itself (shell-like quoting, `{file}` placeholder). It never runs a shell, so
a remote file name can't inject commands. If the command is missing or exits with an error
straight away, the message is shown instead of failing silently. With no editor set,
`shell.openPath` uses the desktop's default app.

## Telnet

`src/main/telnet.ts` is a small RFC 854 client. It agrees to terminal type (reports
`XTERM-256COLOR`), window size (NAWS, sent again on resize), suppress-go-ahead and server
echo, refuses everything else, and never answers the same option twice (no negotiation
loops). Input is sent with CR LF line ends and IAC doubled. If the session has a username
or saved password, the first `login:`/`Username:` and `Password:` prompts are answered
once each; after that it is a plain terminal. Telnet goes through the session's VPN like
SSH does.

## Built-in browser

- **Certificates**: `certificate-error` only applies to webviews. An untrusted
  certificate asks the user (subject, issuer, expiry, SHA-256 fingerprint). Trusting it
  stores the fingerprint for that `host:port`; a different certificate later asks again
  and says it changed.
- **HTTP auth**: the `login` event opens a sign-in dialog. Credentials are not stored.
- **Errors**: `did-fail-load` shows an overlay with a hint per error code and buttons for
  retry and the other scheme. Devices that only speak TLS 1.0/1.1 or old ciphers cannot be
  opened: Chromium removed them.
- Ports Chromium blocks by default (X11 6000, 10080, SIP 5060, …) are allowed, because
  appliances use them.

## Appearance

`src/shared/omarchy-themes.ts` is generated from Omarchy's `colors.toml` files by
`scripts/import-omarchy-themes.mjs`, so the palettes ship with the app and work on any
distro. `src/renderer/appearance.ts` sets CSS variables for the chosen palette (borders,
muted text and hover colours are mixed from them, so light themes work too), gives
xterm.js its 16 ANSI colours, and notifies open terminals so they restyle live. The editor
reads the same CSS variables. Fonts: JetBrains Mono and Hack are bundled as woff2; other
monospace families come from `fc-list`. Font names are validated before they reach CSS.

## RDP

FreeRDP 3 runs in its own window (embedding is not possible under Wayland). Arguments,
including the password, go over stdin via `/args-from:stdin` so they never appear in `ps`.

## Security model

- Renderer: `contextIsolation`, `sandbox`, no Node, strict CSP, navigation blocked.
- Webviews: preload stripped, sandboxed, only partitions created by the main process are
  allowed; popups open in the same tab instead of escaping to the system browser.
- Secrets: stored in the Secret Service keyring via `secret-tool` (attributes
  `application=mobalinux session=<id>`), passed on stdin. Electron's `safeStorage` is not
  used: outside GNOME/KDE (e.g. Hyprland) it falls back to a hard-coded key. Config file
  is `0600` and only records which sessions have a saved password.

## Installing missing tools

Missing tools are reported with an error whose message ends in `[install:<feature>]`
(`src/main/packages.ts`); it crosses IPC as text. The renderer strips the marker, asks
`packages:plan` for the command, and shows it with an Install button. Installing runs the
package manager through `pkexec` with fixed package names (never anything from the
renderer), then the failed action is retried. pacman uses `-S --needed` without `-y`, so it
never causes a partial upgrade.

## Troubleshooting

**OpenVPN: `unshare: write failed /proc/self/uid_map: Operation not permitted`**: user
namespaces are restricted. On Ubuntu 24.04+:

```sh
sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0
```

or install an AppArmor profile for MobaLinux allowing `userns`.

**L2TP: "Not authorized" with no password prompt**: no polkit authentication agent is
running. Most desktops start one; on a bare window manager start e.g. `polkit-gnome` or
`hyprpolkitagent`. The VPN log (`~/.config/MobaLinux/logs/connections.log`) shows the last
lines from charon, xl2tpd and pppd when a connection fails.
