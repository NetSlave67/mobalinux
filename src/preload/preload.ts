import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { MobaApi } from '../shared/api';

const invoke =
  (channel: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke(channel, ...args);

const api: MobaApi = {
  config: invoke('config:get'),
  saveGroup: invoke('group:save'),
  deleteGroup: invoke('group:delete'),
  saveSession: invoke('session:save'),
  deleteSession: invoke('session:delete'),
  deleteSessions: invoke('session:deleteMany'),
  saveVpn: invoke('vpn:save'),
  vpnCheck: invoke('vpn:check'),
  deleteVpn: invoke('vpn:delete'),
  pickFile: invoke('file:pick'),

  vpnStatus: invoke('vpn:status'),
  vpnUp: invoke('vpn:up'),
  vpnDown: invoke('vpn:down'),
  onVpnStatus: (cb) => void ipcRenderer.on('vpn:status', (_e, s) => cb(s)),

  sshOpen: invoke('ssh:open'),
  localOpen: invoke('local:open'),
  installPlan: invoke('packages:plan'),
  webBlank: invoke('web:blank'),
  clipboardRead: invoke('clipboard:read'),
  onShortcut: (cb) => void ipcRenderer.on('app:shortcut', (_e, name) => cb(name)),
  clipboardWrite: invoke('clipboard:write'),
  installPackages: invoke('packages:install'),
  sshWrite: (tabId, data) => ipcRenderer.send('ssh:write', tabId, data),
  sshResize: (tabId, cols, rows) => ipcRenderer.send('ssh:resize', tabId, cols, rows),
  sshClose: (tabId) => ipcRenderer.send('ssh:close', tabId),
  onSshData: (cb) => void ipcRenderer.on('ssh:data', (_e, id, data) => cb(id, data)),
  onSshExit: (cb) => void ipcRenderer.on('ssh:exit', (_e, id, reason) => cb(id, reason)),
  sshStats: (tabId, on) => ipcRenderer.send('ssh:stats', tabId, on),
  onSshStats: (cb) => void ipcRenderer.on('ssh:stats', (_e, id, stats) => cb(id, stats)),
  onSshStall: (cb) => void ipcRenderer.on('ssh:stall', (_e, id, stalled) => cb(id, stalled)),

  sftpHome: invoke('sftp:home'),
  sftpList: invoke('sftp:list'),
  sftpRead: invoke('sftp:read'),
  sftpWrite: invoke('sftp:write'),
  sftpNewFile: invoke('sftp:newFile'),
  sftpMkdir: invoke('sftp:mkdir'),
  sftpRename: invoke('sftp:rename'),
  sftpDelete: invoke('sftp:delete'),
  sftpDownload: invoke('sftp:download'),
  sftpUpload: invoke('sftp:upload'),
  sftpOpenExternal: invoke('sftp:openExternal'),
  onSftpProgress: (cb) => void ipcRenderer.on('sftp:progress', (_e, id, p) => cb(id, p)),
  onSftpSynced: (cb) =>
    void ipcRenderer.on('sftp:synced', (_e, id, path, error) => cb(id, path, error)),
  pathForFile: (file) => webUtils.getPathForFile(file),

  telnetOpen: invoke('telnet:open'),
  settings: invoke('settings:get'),
  saveSettings: invoke('settings:save'),
  editors: invoke('editors:list'),
  fonts: invoke('fonts:list'),
  onPrompt: (cb) => void ipcRenderer.on('prompt', (_e, id, req) => cb(id, req)),
  answerPrompt: invoke('prompt:answer'),

  passwordStatus: invoke('passwords:status'),
  markAskedMaster: invoke('passwords:askedMaster'),
  enableMaster: invoke('passwords:enableMaster'),
  disableMaster: invoke('passwords:disableMaster'),
  changeMaster: invoke('passwords:changeMaster'),
  lockPasswords: invoke('passwords:lock'),
  revealPasswords: invoke('passwords:reveal'),
  setPassword: invoke('passwords:set'),
  exportSessions: invoke('sessions:export'),
  importSessions: invoke('sessions:import'),

  rdpOpen: invoke('rdp:open'),
  webOpen: invoke('web:open'),
} as MobaApi;

contextBridge.exposeInMainWorld('moba', api);
