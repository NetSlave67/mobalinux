# Architecture

```
src/
  shared/     types and validation used by both processes
  main/       Electron main process: store, SSH, SFTP, RDP, VPN, IPC
    vpn/      tunnel manager, WireGuard and OpenVPN launchers, SOCKS5 server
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

**WireGuard** runs through [wireproxy](https://github.com/pufferffish/wireproxy), a
userspace WireGuard client with a built-in SOCKS5 server. No tun device, no root.

**OpenVPN** needs a tun device, so it runs inside a rootless namespace:

1. `unshare --user --map-root-user --net --mount --pid` creates an empty network namespace
   where OpenVPN is root.
2. `slirp4netns` gives that namespace outbound connectivity in userspace (to reach the VPN
   server) and forwards `127.0.0.1:<port>` on the host to the namespace.
3. OpenVPN connects and installs its routes inside the namespace only. Pushed DNS servers
   go into a bind-mounted `/etc/resolv.conf` that only the namespace sees.
4. A small SOCKS5 server (`src/main/vpn/socks-server.ts`, run with Electron's bundled
   Node) listens inside the namespace. DNS lookups and connections happen there.

When MobaLinux exits, the namespace's init process dies and the kernel tears everything
down (`--kill-child`).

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

## Troubleshooting

**OpenVPN: `unshare: write failed /proc/self/uid_map: Operation not permitted`**: user
namespaces are restricted. On Ubuntu 24.04+:

```sh
sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0
```

or install an AppArmor profile for MobaLinux allowing `userns`.
