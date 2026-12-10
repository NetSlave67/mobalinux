import { describe, expect, it } from 'vitest';
import { languageFor } from '../../src/shared/languages';

describe('languageFor', () => {
  it.each([
    ['/etc/nginx/nginx.conf', 'nginx'],
    ['/etc/nginx/sites-available/default', 'nginx'],
    ['/etc/nginx/conf.d/app.conf', 'nginx'],
    ['/root/.bashrc', 'shell'],
    ['/opt/deploy.sh', 'shell'],
    ['/srv/app/docker-compose.yml', 'yaml'],
    ['/srv/app/Dockerfile', 'dockerfile'],
    ['/etc/systemd/system/app.service', 'properties'],
    ['/etc/mysql/my.cnf', 'properties'],
    ['/srv/app/.env', 'properties'],
    ['/srv/app/package.json', 'json'],
    ['/srv/app/main.py', 'python'],
    ['/var/www/index.PHP', 'html'],
    ['/srv/fix.patch', 'diff'],
  ])('%s -> %s', (path, lang) => expect(languageFor(path)).toBe(lang));

  it.each(['/var/log/syslog', '/home/u/notes.txt', '/etc/hostname', '/bin/ls'])(
    'plain text for %s',
    (path) => expect(languageFor(path)).toBeUndefined(),
  );
});
