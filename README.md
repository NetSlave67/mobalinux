# MobaLinux

A small remote-session manager for Linux, in the spirit of MobaXterm. One window for SSH
terminals, RDP sessions and web admin pages, organised into groups, with VPNs that stay
inside the app.

- **SSH**: tabbed terminals (xterm.js), password, key or agent auth, host-key pinning.
  Sessions ride out slow or silent links: a tab shows "waiting" instead of hanging up,
  and only gives up after five minutes without a word from a server that normally answers.
- **Local terminal**: a shell on this computer in a tab, no saved session needed (the
  terminal button at the end of the tab bar, or Ctrl+Shift+T).
- **Browser tab**: a blank page to type any address or a search into (the globe button, or
  Ctrl+Shift+B).
- **Inside a VPN**: open a terminal or a browser tab inside a VPN, from its row in the VPN
  list or from the terminal and globe buttons. The terminal is a shell on the VPN's network:
  `ping`, `nmap`, `traceroute`, `ssh` and `curl` reach the far side and use its DNS, while
  your computer's own connections (say a WireGuard you need to reach the client) stay as
  they are. Ctrl+Shift+T and Ctrl+Shift+B always open on this computer.
- **Copy and paste in terminals**: Ctrl+Shift+C / Ctrl+Shift+V, or Ctrl+C with text selected
  and Ctrl+V; Ctrl+C with nothing selected still interrupts. Right-click for a menu, also
  in the file editor, text fields and web pages.
- **Server stats**: CPU, memory, disk, network, load and uptime under SSH terminals to
  Linux servers and MikroTik routers. Linux is read from `/proc` by one long-running
  command every 3 s (no new login per sample); RouterOS through `/system resource print`
  every 10 s. Other devices are left alone. Can be turned off in Settings.
- **Split view**: show two terminals side by side, stacked, or four in a grid (the button
  at the end of the tab bar, or right-click a tab). Clicking a tab puts it in the focused pane.
  A dropped session says why and reconnects when you press Enter.
- **Telnet**: for switches and older devices. Answers the login and password prompts
  with the saved credentials.
- **Files (SFTP)**: a collapsible, resizable file browser beside every SSH terminal.
  Right-click a file, a folder or empty space for everything: new file, new folder,
  upload, download, rename, delete, copy path. Transfers show progress; drag files and
  folders in to upload. Edit with syntax highlighting (Ctrl+S saves back to the server),
  or **Open in my editor** and every save uploads. Files use their own SSH connection, so
  a transfer or SFTP hiccup never drops your terminal.
- **RDP**: launches FreeRDP 3 with the session's settings.
- **Built-in browser**: router, firewall and hypervisor web UIs in a tab. Self-signed
  certificates are shown and can be trusted per device (remembered, and you are warned if
  it changes). HTTP logins get a sign-in dialog. Failed pages say why and offer a retry
  or the other scheme (http/https).
- **Themes and fonts**: the Omarchy colour palettes (Tokyo Night, Catppuccin, Gruvbox,
  Nord, Rosé Pine, Kanagawa, Everforest, Solitude and more, light ones included) for the
  whole app, terminals and editor. JetBrains Mono and Hack are built in; any monospace
  font you have installed (Nerd Fonts too) can be picked, with a size and the option to
  use it for the whole interface.
- **Groups**: one group per site or customer, bound to a VPN if needed. Each session shows
  a symbol for its service (SSH, Telnet, RDP, Web). Click a group to fold it away; the
  app remembers, and filtering opens everything that matches. **Select** (or Ctrl+click,
  Shift+click for a range) picks several sessions to delete at once, saved passwords
  included.
- **Passwords**: MobaLinux offers a master password on first start. Without one, passwords
  are kept in your desktop keyring; with one, in an
  encrypted vault (scrypt + AES-256-GCM) that MobaLinux unlocks once per run. The
  Passwords screen (gear menu) shows, copies and changes them after asking for the master
  password again. A forgotten master password can't be recovered.
- **Export and import**: groups and sessions to a file, for backups or another computer.
  With passwords included, the whole file is encrypted with a password you choose.
- **App-scoped VPNs**: WireGuard, OpenVPN and L2TP (with or without IPsec) tunnels that only MobaLinux uses. Your
  system routes, DNS and other apps are never touched. For L2TP and OpenVPN you can send
  only some networks through the tunnel (say `10.0.0.0/8 192.168.50.0/24`) and let the rest
  of the VPN's terminals and tabs go out normally. Several VPNs can be up at once.

## Install

Grab a build from the [Releases page](https://github.com/NetSlave67/mobalinux/releases/latest):

| Distro                 | File                            | Install                                                   |
| ---------------------- | ------------------------------- | --------------------------------------------------------- |
| Any                    | `MobaLinux-<version>.AppImage`  | `chmod +x MobaLinux-*.AppImage && ./MobaLinux-*.AppImage` |
| Debian / Ubuntu / Mint | `mobalinux_<version>_amd64.deb` | `sudo apt install ./mobalinux_*.deb`                      |
| Arch / Manjaro         | `mobalinux-<version>.pacman`    | `sudo pacman -U mobalinux-*.pacman`                       |

### Optional runtime tools

You don't have to install these up front. The `.deb` brings the RDP, OpenVPN and keyring
tools along by default. Whenever a feature needs something that's missing, MobaLinux shows
the exact install command and an **Install** button, which asks for your admin password and
runs your package manager (apt, pacman, dnf or zypper), then tries again.

| Feature   | Needs                                                         | Debian / Ubuntu                                               | Arch                                |
| --------- | ------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------- |
| RDP       | FreeRDP 3                                                     | `freerdp3-x11` or `freerdp3-sdl`                              | `freerdp`                           |
| WireGuard | `wg` (wireguard-tools), `slirp4netns`; kernel WireGuard       | `wireguard-tools slirp4netns uidmap`                          | `wireguard-tools slirp4netns`       |
| OpenVPN   | `openvpn`, `slirp4netns`, `unshare` (util-linux)              | `openvpn slirp4netns uidmap`                                  | `openvpn slirp4netns`               |
| L2TP      | `xl2tpd`, `pppd`, `slirp4netns`, polkit; strongSwan for IPsec | `xl2tpd ppp slirp4netns strongswan-swanctl strongswan-charon` | `xl2tpd ppp slirp4netns strongswan` |

Without `wg` or kernel WireGuard (Linux 5.6+), WireGuard falls back to the bundled
`wireproxy`: browser tabs and sessions still work, but not terminals.

OpenVPN and WireGuard need unprivileged user namespaces, which are on by default on current Ubuntu,
Debian and Arch kernels. On Ubuntu 24.04+ AppArmor may restrict them; see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#troubleshooting).

L2TP is different: pppd and IPsec need root, so bringing an L2TP VPN up asks for your
admin password (polkit). The tunnel still runs in a private network namespace, so your
system routes, DNS and firewall stay untouched and only MobaLinux uses it. The password
and pre-shared key are kept in the keyring like session passwords. Only IKEv1 with a
pre-shared key is supported for IPsec (what most routers and Windows servers offer).

Some releases don't package everything: FreeRDP 3 is only in bookworm-backports on Debian 12
and missing on Ubuntu 22.04, and current Fedora no longer ships xl2tpd. On Debian and
Ubuntu, installing strongSwan or xl2tpd also enables their system services; MobaLinux
doesn't use them and runs its own copies inside the tunnel's namespace.

## Using it

1. **+ VPN**: pick a WireGuard `.conf` or OpenVPN `.ovpn` file, or enter an L2TP server,
   username, password and (for IPsec) pre-shared key.
2. **+ Group**: name it after the site and choose its VPN (or Direct).
3. **+ Session** (or **+** on a group): SSH, Telnet, RDP or Web. Sessions inherit the group's VPN
   unless you pick another one.
4. Double-click a session. Its VPN comes up on demand.

If a VPN is down or fails, sessions behind it fail to connect. They never fall back to
your normal connection.

To look around a site without saved sessions, use the terminal or globe button on the
VPN's row: it brings the VPN up and opens a shell or a browser tab inside it. There
`ping`, `nmap`, `traceroute` and `ssh` reach the far side and use the VPN's DNS. In
WireGuard and OpenVPN terminals you are root of that private network only, so raw scans
(`nmap -sS`) work too; in L2TP terminals you are yourself. Programs with windows can't open
from such a terminal; command-line tools can.

Saved passwords go into your desktop keyring (GNOME Keyring, KWallet, KeePassXC) through
the Secret Service, never into the config file. This needs `secret-tool` (`libsecret-tools`
on Debian/Ubuntu, part of `libsecret` on Arch). Leave the password empty and SSH asks for
it in the terminal when you connect.

### Your own editor

Open **Settings** (the gear next to **+ Group**) and pick **My editor**. MobaLinux lists
what it finds: your system default app, Omarchy's default editor, VS Code, Zed, Kate,
gedit and others, and terminal editors (Neovim, Vim, Helix, micro, nano) inside your
terminal. **Custom command…** takes any command; the file is added at the end, or where
you write `{file}` (for example `code --wait {file}` or `foot nvim`). You can also make
double-click open files there instead of in the built-in editor.

Config lives in `~/.config/MobaLinux/config.json`. Connection events (connect,
disconnect and the reason) are logged to `~/.config/MobaLinux/logs/connections.log`, which
is the first place to look if sessions drop.

## Development

```sh
git clone https://github.com/NetSlave67/mobalinux.git && cd mobalinux
mise install          # or any Node 22
npm install
npm start             # build and run
npm run check         # format, lint, typecheck, unit + integration tests
npm run test:e2e      # drive the real app with Playwright
npm run dist          # AppImage, .deb and .pacman into release/
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for conventions and
[docs/PLANNING.md](docs/PLANNING.md) for the roadmap.

## License

Bundled fonts keep their own licences: JetBrains Mono (SIL OFL 1.1) and Hack (MIT /
Bitstream Vera), in `src/renderer/fonts/`. Theme palettes are taken from Omarchy's
built-in themes; `node scripts/import-omarchy-themes.mjs` regenerates them.

MIT
