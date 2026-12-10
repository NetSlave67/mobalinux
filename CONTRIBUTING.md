# Contributing

## Setup

```sh
mise install   # Node 22 from mise.toml; any Node 22 works
npm install
npm start
```

Recommended editor extensions are listed in `.vscode/extensions.json`; VS Code offers to
install them when you open the folder.

## Before you push

```sh
npm run check      # prettier, eslint, tsc, vitest
npm run test:e2e   # Playwright against the built app
```

CI runs the same commands.

## Conventions

- TypeScript strict mode. No `any` unless there is no better type.
- Prettier formats; don't hand-format. ESLint must pass with no warnings.
- Keep the renderer framework-free. If a component outgrows `app.ts`, split it into a
  module rather than adding a framework.
- Main-process code that touches the system (spawning, files, sockets) takes its
  dependencies as parameters so tests can pass fakes.
- Every bug fix comes with a test that fails without it.
- Comments explain why, not what.

## Tests

| Folder              | What goes there                                   |
| ------------------- | ------------------------------------------------- |
| `tests/unit`        | Pure functions, classes with fakes, fake binaries |
| `tests/integration` | Real protocols in-process (SSH server, SOCKS)     |
| `tests/e2e`         | The packaged UI driven by Playwright              |
| `tests/helpers`     | Shared servers and utilities                      |

E2E tests run with the window hidden locally (`MOBALINUX_HIDDEN=1`) and under Xvfb in CI.
Each test gets its own data directory via `MOBALINUX_DATA_DIR`.

## Commits

Short imperative subject (`Add SSH reconnect button`), body explains why if it isn't
obvious. One logical change per commit.

## Releases

Push a tag `vX.Y.Z`. The release workflow builds AppImage, .deb and .pacman with wireproxy
bundled and attaches them to a GitHub release.
