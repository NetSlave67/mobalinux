/* eslint-disable @typescript-eslint/no-require-imports, no-console -- a plain Node script run inside a container */
// Release check, run inside a clean container with the installed package:
//   ELECTRON_RUN_AS_NODE=1 /opt/MobaLinux/mobalinux scripts/check-pty.cjs
// Fails when the native terminal library can't load there (e.g. built against a newer glibc).
const pty = require('/opt/MobaLinux/resources/app.asar/node_modules/node-pty');

let out = '';
const p = pty.spawn('/bin/sh', ['-c', 'echo pty-ok'], { cols: 80, rows: 24 });
p.onData((d) => (out += d));
p.onExit(() => {
  if (!out.includes('pty-ok')) {
    console.error(`unexpected output: ${JSON.stringify(out)}`);
    process.exit(1);
  }
  console.log('local terminals work');
  process.exit(0);
});
setTimeout(() => (console.error('timed out'), process.exit(1)), 10_000);
