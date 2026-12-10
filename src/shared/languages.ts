// Which syntax highlighting to use for a remote file, from its name.
export type LanguageKey =
  | 'shell'
  | 'nginx'
  | 'yaml'
  | 'json'
  | 'javascript'
  | 'typescript'
  | 'python'
  | 'xml'
  | 'html'
  | 'css'
  | 'markdown'
  | 'sql'
  | 'properties'
  | 'toml'
  | 'dockerfile'
  | 'lua'
  | 'diff';

const BY_NAME: Record<string, LanguageKey> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  '.bashrc': 'shell',
  '.bash_profile': 'shell',
  '.profile': 'shell',
  '.zshrc': 'shell',
  '.env': 'properties',
  'nginx.conf': 'nginx',
};

const BY_EXT: Record<string, LanguageKey> = {
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  json: 'json',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  py: 'python',
  xml: 'xml',
  svg: 'xml',
  html: 'html',
  htm: 'html',
  php: 'html',
  css: 'css',
  md: 'markdown',
  sql: 'sql',
  ini: 'properties',
  cfg: 'properties',
  cnf: 'properties',
  conf: 'properties',
  properties: 'properties',
  service: 'properties',
  timer: 'properties',
  socket: 'properties',
  network: 'properties',
  toml: 'toml',
  lua: 'lua',
  diff: 'diff',
  patch: 'diff',
};

export function languageFor(path: string): LanguageKey | undefined {
  const name = path.split('/').pop()!.toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  // nginx sites usually end in .conf or have no extension at all
  if (/\/nginx\/(sites-(available|enabled)|conf\.d)\//.test(path)) return 'nginx';
  const ext = name.includes('.') ? name.split('.').pop()! : '';
  return BY_EXT[ext];
}
