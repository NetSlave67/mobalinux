import { execFile } from 'node:child_process';

/** Families that fontconfig reports as monospace but are not text fonts. */
const NOT_TEXT = /emoji|signwriting|symbols|^omarchy$|cursor|icons?\b/i;

/** Turns `fc-list : family` output into a sorted, de-duplicated list of families. */
export function parseFamilies(output: string): string[] {
  const names = output
    .split('\n')
    .map((line) => line.split(',')[0].trim())
    .filter((name) => name && !NOT_TEXT.test(name) && /^[\w .+-]+$/.test(name));
  return [...new Set(names)].sort((a, b) => a.localeCompare(b));
}

/** Installed monospace font families, or [] if fontconfig is not available. */
export function installedMonoFonts(bin = 'fc-list'): Promise<string[]> {
  const list = (spacing: string): Promise<string> =>
    new Promise((resolve) =>
      execFile(bin, [`:spacing=${spacing}`, 'family'], { timeout: 5000 }, (err, out) =>
        resolve(err ? '' : out),
      ),
    );
  return Promise.all([list('mono'), list('dual')]).then((outs) => parseFamilies(outs.join('\n')));
}
