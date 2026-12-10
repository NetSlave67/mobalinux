import { build } from 'esbuild';
import { cpSync, rmSync } from 'node:fs';

const prod = process.env.NODE_ENV === 'production';
const common = {
  bundle: true,
  sourcemap: !prod,
  minify: prod,
  logLevel: 'warning',
  target: 'es2022',
};
const node = { ...common, platform: 'node', format: 'cjs', outExtension: { '.js': '.cjs' } };

rmSync('dist', { recursive: true, force: true });

await Promise.all([
  build({
    ...node,
    entryPoints: { main: 'src/main/main.ts', 'socks-server': 'src/main/vpn/socks-server.ts' },
    outdir: 'dist/main',
    packages: 'external',
  }),
  build({
    ...node,
    entryPoints: ['src/preload/preload.ts'],
    outdir: 'dist/preload',
    external: ['electron'],
  }),
  build({
    ...common,
    entryPoints: ['src/renderer/app.ts'],
    outdir: 'dist/renderer',
    platform: 'browser',
    format: 'esm',
  }),
]);

for (const f of ['index.html', 'styles.css', 'fonts']) {
  cpSync(`src/renderer/${f}`, `dist/renderer/${f}`, { recursive: true });
}
