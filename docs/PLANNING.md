# Planning

## Goal

A Linux equivalent of the parts of MobaXterm used to manage remote sites: SSH, RDP, a
built-in browser, grouped sessions, and per-site VPNs that never leak onto the host.
Ships as AppImage, .deb and .pacman so it runs on Ubuntu, Debian, Arch and derivatives.

Out of scope: X server, serial, macros, plugins, Windows/macOS.

## Stack

| Concern   | Choice                | Why                                                                       |
| --------- | --------------------- | ------------------------------------------------------------------------- |
| Shell     | Electron              | Chromium for the browser tab, per-tab proxying, one build for all distros |
| Terminal  | xterm.js              | De facto standard, fast                                                   |
| SSH       | ssh2                  | Pure JS, no native build, SOCKS-friendly                                  |
| RDP       | FreeRDP 3 (external)  | Mature; embedding is impossible on Wayland anyway                         |
| WireGuard | wireproxy             | Userspace, no root, SOCKS5 built in                                       |
| OpenVPN   | unshare + slirp4netns | Rootless, real kernel tun, isolated routes                                |
| Packaging | electron-builder      | AppImage, deb, pacman from one config                                     |
| Tests     | Vitest, Playwright    | Unit/integration in Node; e2e against the real app                        |

## Milestones

### M1: Core (done)

- [x] Project scaffold, lint, format, CI
- [x] Store: groups, sessions, VPN profiles, encrypted passwords, host-key pinning
- [x] SSH terminal tabs with TOFU host keys
- [x] Web tabs (built-in browser) with back/forward/reload/address bar
- [x] RDP via FreeRDP 3, credentials over stdin
- [x] VPN manager with WireGuard (wireproxy) and OpenVPN (rootless netns)
- [x] Fail-closed routing for VPN-bound sessions
- [x] SFTP file browser per SSH tab: browse, upload/drag-drop, download, rename, delete,
      new folder, edit text files in an editor tab

### M1.5: Files and stability (done)

- [x] SFTP on its own SSH connection (a failing SFTP server can't drop the terminal)
- [x] Disconnect reasons in the terminal, Enter to reconnect (same tab, editors keep working)
- [x] Connection log with rotation
- [x] Collapsible (rail) and resizable file panel, remembered
- [x] Folder upload/download, drag-and-drop folders, transfer progress
- [x] Open in system editor, auto-upload on save
- [x] Syntax highlighting (CodeMirror), search, line numbers
- [x] AppImage, .deb, .pacman builds

### M1.6: Menus, Telnet, browser fixes (done)

- [x] Right-click menus on files, folders and empty space; new file
- [x] Settings: choose my editor (detected list or custom command), double-click action
- [x] Telnet sessions with option negotiation (NAWS, TTYPE, echo) and auto-login
- [x] Browser: trust self-signed certificates per host:port (TOFU, change warning)
- [x] Browser: HTTP auth sign-in dialog, error page with hints, retry and http/https swap
- [x] Browser: allow ports Chromium blocks by default (e.g. 6000, 10080)

### M1.7: Appearance (done)

- [x] Themes from Omarchy's built-in palettes, light and dark, with live preview
- [x] Bundled JetBrains Mono and Hack, installed monospace fonts, size, interface font

### M1.8: Sidebar (done)

- [x] Service symbols per session
- [x] Collapsible groups (remembered), collapse/expand all, filter opens matches
- [x] Multi-select (Select mode, Ctrl+click, Shift+click, group checkbox) and batch delete

### M2: Daily-driver polish

- [ ] Verify OpenVPN namespace end to end on Ubuntu 24.04, Debian 12, Arch (CI job with a test OpenVPN server in a container)
- [ ] Bundle wireproxy in release builds (`scripts/fetch-wireproxy.sh` in the release workflow)
- [ ] Encrypted SSH key passphrase prompt
- [ ] Keyboard-interactive / 2FA prompts
- [ ] Duplicate session, drag sessions between groups
- [ ] Import from MobaXterm `.mxtsessions` and `~/.ssh/config`

### M3: Nice to have

- [ ] SFTP: cancel a running transfer, multi-select, recursive delete with confirmation
- [ ] Per-session keepalive interval (for devices that drop idle sessions)
- [ ] Local terminal tab
- [ ] SSH jump hosts
- [ ] Split panes
- [ ] Encrypted config export/import for moving between machines
- [ ] AUR package and a Flatpak

## Test plan

Every feature has tests at the cheapest level that proves it works.

| Area          | Unit                                                                             | Integration                                                 | E2E                                              |
| ------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------ |
| Validation    | hosts, ports, URLs, schemes                                                      |                                                             | form shows errors                                |
| Store         | CRUD, persistence, 0600, secrets, VPN inheritance, cascade deletes, corrupt file |                                                             | persists across restart                          |
| SSH           | fingerprint format, `~` expansion                                                | real server: auth, TOFU, key change, refused, through SOCKS | open tab, type, close, error shown               |
| Telnet        | IAC parsing, negotiation, NAWS escaping, input encoding, auto-login              | fake device: login, echo, resize, drops, through SOCKS      | auto-login, typing, drop message                 |
| Files / SFTP  | names, sorting, languages, external-edit watcher, editor commands                | real SFTP: list, edit, new file, folders, progress          | menus, new file, upload/download, my editor      |
| RDP           | args, newline injection, FreeRDP 3 detection, stdin handoff                      |                                                             |                                                  |
| Browser       | trusted certificate store                                                        |                                                             | loads, cert trust prompt, HTTP login, error page |
| VPN manager   | up/down, dedupe, errors, retry, unexpected exit                                  | SSH through a tunnel, fails after down                      | tunnel failure blocks the session                |
| WireGuard     | config generation                                                                | launch/stop with a fake wireproxy, cleanup                  |                                                  |
| OpenVPN       | namespace flags, no shell injection, `sh -n`, DNS hook, port forward request     | (M2: real server in CI)                                     |                                                  |
| SOCKS5 server | IPv4, domain, large payloads, refused, bad auth/cmd/atyp                         |                                                             |                                                  |
| Groups / UI   |                                                                                  |                                                             | create, edit, filter, delete, VPN badge, unlink  |

Run everything with `npm run check && npm run test:e2e`.

## Risks

- **User namespaces disabled** (hardened kernels, Ubuntu AppArmor restriction): OpenVPN
  won't start; error tells the user why. WireGuard is unaffected.
- **AppImage + namespaces**: the namespace runs Electron's bundled Node from the AppImage
  mount; verify on each distro (M2).
- **FreeRDP 2 only distros** (Ubuntu 22.04): RDP needs FreeRDP 3; document or add a
  fallback that passes `/p:` with a warning.
