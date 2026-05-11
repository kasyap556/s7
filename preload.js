const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // ── File I/O ──────────────────────────────────────────────────
  saveFile: (content, defaultName) =>
    ipcRenderer.invoke('save-file', { content, defaultName }),

  openFile: () =>
    ipcRenderer.invoke('open-file-dialog'),

  // ── Menu-triggered events ─────────────────────────────────────
  onOpenFile:   (cb) => ipcRenderer.on('open-file',   (_, data) => cb(data)),
  onSaveOutput: (cb) => ipcRenderer.on('save-output', () => cb()),
  onSwitchMode: (cb) => ipcRenderer.on('switch-mode', (_, mode) => cb(mode)),

  // ── Phase 3: Vitals Monitor ───────────────────────────────────
  startVitals:       () => ipcRenderer.invoke('start-vitals'),
  stopVitals:        () => ipcRenderer.invoke('stop-vitals'),
  onVitalsSnapshot:  (cb) => ipcRenderer.on('vitals-snapshot', (_, data) => cb(data)),

  // ── Phase 3: File Watcher ─────────────────────────────────────
  watchFile:   (filePath) => ipcRenderer.invoke('watch-file', filePath),
  unwatchFile: ()         => ipcRenderer.invoke('unwatch-file'),
  onFileChanged: (cb) => ipcRenderer.on('file-changed-externally', (_, data) => cb(data)),
  onFileDeleted: (cb) => ipcRenderer.on('file-deleted',            (_, data) => cb(data)),

  // ── Phase 3: Background Worker ────────────────────────────────
  runAnalysisWorker: (payload) => ipcRenderer.invoke('run-analysis-worker', payload),

  // ── Platform ──────────────────────────────────────────────────
  platform:   process.platform,
  isElectron: true
});
