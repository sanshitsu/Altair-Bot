const { contextBridge, ipcRenderer } = require('electron');

function makeEventSubscriber(channel) {
  return (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('d2dClient', {
  init: () => ipcRenderer.invoke('d2d:init'),
  authRequestOtp: (discordId) => ipcRenderer.invoke('d2d:auth-request-otp', discordId),
  authVerifyOtp: (payload) => ipcRenderer.invoke('d2d:auth-verify-otp', payload),
  authLogout: () => ipcRenderer.invoke('d2d:auth-logout'),
  checkConnection: () => ipcRenderer.invoke('d2d:check-connection'),
  saveTasks: (payload) => ipcRenderer.invoke('d2d:save-tasks', payload),
  checkRollover: (member) => ipcRenderer.invoke('d2d:check-rollover', member),
  submitReport: (payload) => ipcRenderer.invoke('d2d:submit', payload),
  saveWebhook: (webhookUrl) => ipcRenderer.invoke('d2d:save-webhook', webhookUrl),
  syncPlane: (member) => ipcRenderer.invoke('d2d:sync-plane', member),
  pushPlaneStatus: (payload) => ipcRenderer.invoke('d2d:push-plane-status', payload),
  savePlaneKey: (apiKey) => ipcRenderer.invoke('d2d:save-plane-key', apiKey),
  savePlaneUserId: (planeUserId) => ipcRenderer.invoke('d2d:save-plane-user-id', planeUserId),
  openConfigDir: () => ipcRenderer.invoke('d2d:open-config-dir'),
  openExternalUrl: (url) => ipcRenderer.invoke('d2d:open-external-url', url),
  checkUpdate: () => ipcRenderer.invoke('d2d:check-update'),
  applyUpdate: () => ipcRenderer.invoke('d2d:apply-update'),

  // Team Sync, RBAC, Delegasi, Attendance & History
  syncTeamConfig: () => ipcRenderer.invoke('d2d:sync-team-config'),
  getTeamState: (date) => ipcRenderer.invoke('d2d:get-team-state', date),
  delegateTask: (payload) => ipcRenderer.invoke('d2d:delegate-task', payload),
  setAttendance: (payload) => ipcRenderer.invoke('d2d:set-attendance', payload),
  getHistory: (payload) => ipcRenderer.invoke('d2d:get-history', payload),
  savePrefs: (prefs) => ipcRenderer.invoke('d2d:save-prefs', prefs),
  setUnsyncedState: (hasUnsynced) => ipcRenderer.invoke('d2d:set-unsynced-state', Boolean(hasUnsynced)),

  // Recap (Leader & Co-Leader only)
  recapPreview: (payload) => ipcRenderer.invoke('d2d:recap-preview', payload),
  openRecapNotepad: (payload) => ipcRenderer.invoke('d2d:open-recap-notepad', payload),
  sendRecapNow: (payload) => ipcRenderer.invoke('d2d:send-recap-now', payload),

  // Push Events from Main
  onUpdateReady: makeEventSubscriber('d2d:update-ready'),
  onTeamStateUpdated: makeEventSubscriber('d2d:team-state-updated'),
  onConfigUpdated: makeEventSubscriber('d2d:config-updated'),
  onAuthInvalidated: makeEventSubscriber('d2d:auth-invalidated'),
  onDelegationReceived: makeEventSubscriber('d2d:delegation-received'),
  onTrayTriggerSubmit: makeEventSubscriber('d2d:tray-trigger-submit'),
});
