const { app, BrowserWindow, Menu, shell, dialog, ipcMain } = require('electron');
const path = require('path');
const fs   = require('fs');
const { Worker } = require('worker_threads');

// ── Chokidar (graceful: only load if installed) ───────────────────
let chokidar = null;
try { chokidar = require('chokidar'); } catch (_) {}

// ── Globals ───────────────────────────────────────────────────────
let mainWindow;
let fileWatcher   = null;
let memoryPoller  = null;
let memoryHistory = [];   // rolling 3-sample window for leak detection

// ═══════════════════════════════════════════════════════════════════
//  WINDOW
// ═══════════════════════════════════════════════════════════════════
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600,
    title: 'CodeLens — Code Translator & Structure Visualizer',
    backgroundColor: '#080b14',
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    frame: process.platform !== 'win32',
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    icon: path.join(__dirname, 'assets', 'icon.png'),
  });

  if (process.platform === 'win32') mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile('index.html');
  mainWindow.once('ready-to-show', () => { mainWindow.show(); mainWindow.focus(); });
  mainWindow.on('closed', () => {
    mainWindow = null;
    stopMemoryMonitor();
    stopFileWatcher();
  });
}

// ═══════════════════════════════════════════════════════════════════
//  MENU
// ═══════════════════════════════════════════════════════════════════
function buildMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Code File...', accelerator: 'CmdOrCtrl+O',
          click: async () => {
            const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
              title: 'Open Code File',
              filters: [{ name: 'Code Files', extensions: ['py','js','ts','java','cpp','c','cs','go','rs','php','rb','kt','swift'] }, { name: 'All Files', extensions: ['*'] }],
              properties: ['openFile']
            });
            if (!canceled && filePaths.length > 0) {
              const content = fs.readFileSync(filePaths[0], 'utf8');
              const ext     = path.extname(filePaths[0]).slice(1);
              mainWindow.webContents.send('open-file', { content, ext, name: path.basename(filePaths[0]) });
              // Auto-watch the opened file
              startFileWatcher(filePaths[0]);
            }
          }
        },
        {
          label: 'Save Translation...', accelerator: 'CmdOrCtrl+S',
          click: async () => { mainWindow.webContents.send('save-output'); }
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }]
    },
    {
      label: 'View',
      submenu: [
        { label: 'Translator Mode', accelerator: 'CmdOrCtrl+1', click: () => mainWindow.webContents.send('switch-mode', 'translate') },
        { label: 'Structure Mode',  accelerator: 'CmdOrCtrl+2', click: () => mainWindow.webContents.send('switch-mode', 'diagram') },
        { label: 'Full View',       accelerator: 'CmdOrCtrl+3', click: () => mainWindow.webContents.send('switch-mode', 'both') },
        { type: 'separator' },
        { role: 'reload', label: 'Reload App' }, { role: 'toggleDevTools', label: 'Developer Tools' },
        { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' }, { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Help',
      submenu: [{
        label: 'About CodeLens',
        click: () => dialog.showMessageBox(mainWindow, {
          type: 'info', title: 'About CodeLens', message: 'CodeLens v2.0.0',
          detail: 'Code Translator & Structure Visualizer\n\nPhase 1: Impact-First LOD Visualizer\nPhase 2: IIR Semantic Translation\nPhase 3: Native HUD (Vitals + Watcher)\nPhase 4: Anti-Gravity Validation Loop\n\nBuilt with Electron + Mermaid.js',
          buttons: ['OK']
        })
      }]
    }
  ];
  if (process.platform === 'darwin') template.unshift({ role: 'appMenu' });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ═══════════════════════════════════════════════════════════════════
//  PHASE 3 — VITALS MONITOR (Memory Leak Detection)
// ═══════════════════════════════════════════════════════════════════
function startMemoryMonitor() {
  if (memoryPoller) return;
  memoryHistory = [];

  memoryPoller = setInterval(() => {
    if (!mainWindow) return;
    const mem = process.memoryUsage();
    const heapMB = +(mem.heapUsed / 1e6).toFixed(2);

    // Rolling 3-sample window
    memoryHistory.push(heapMB);
    if (memoryHistory.length > 3) memoryHistory.shift();

    // Leak heuristic: 3 consecutive samples each ≥10% larger than previous
    const isLeaking = memoryHistory.length === 3 &&
      memoryHistory[1] >= memoryHistory[0] * 1.10 &&
      memoryHistory[2] >= memoryHistory[1] * 1.10;

    // Per-process metrics via app.getAppMetrics()
    let rendererRSSMB = 0;
    try {
      const metrics = app.getAppMetrics();
      const renderer = metrics.find(p => p.type === 'renderer');
      if (renderer) rendererRSSMB = +((renderer.memory.workingSetSize || 0) / 1024).toFixed(2);
    } catch (_) {}

    mainWindow.webContents.send('vitals-snapshot', {
      heapUsedMB:  heapMB,
      heapTotalMB: +(mem.heapTotal / 1e6).toFixed(2),
      rssMB:       +(mem.rss / 1e6).toFixed(2),
      rendererRSSMB,
      isLeaking,
      timestamp:   Date.now()
    });
  }, 2000);
}

function stopMemoryMonitor() {
  if (memoryPoller) { clearInterval(memoryPoller); memoryPoller = null; }
  memoryHistory = [];
}

// ═══════════════════════════════════════════════════════════════════
//  PHASE 3 — FILE WATCHER (Live Reload)
// ═══════════════════════════════════════════════════════════════════
function startFileWatcher(filePath) {
  stopFileWatcher();
  if (!chokidar || !filePath) return;

  fileWatcher = chokidar.watch(filePath, {
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 }
  });

  fileWatcher.on('change', () => {
    if (!mainWindow) return;
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const ext     = path.extname(filePath).slice(1);
      mainWindow.webContents.send('file-changed-externally', {
        content, ext, name: path.basename(filePath), filePath,
        changedAt: new Date().toISOString()
      });
    } catch (_) {}
  });

  fileWatcher.on('unlink', () => {
    if (mainWindow) mainWindow.webContents.send('file-deleted', { filePath });
  });
}

function stopFileWatcher() {
  if (fileWatcher) { fileWatcher.close(); fileWatcher = null; }
}

// ═══════════════════════════════════════════════════════════════════
//  PHASE 3 — BACKGROUND WORKER (CPU-safe Analysis)
// ═══════════════════════════════════════════════════════════════════
// Worker thread script (inline eval) — runs analyzeCode equivalent
// in a background thread so it never blocks the main/renderer thread.
const WORKER_SCRIPT = `
const { workerData, parentPort } = require('worker_threads');
// Receive serialized structure from renderer, compute complexity scores
const { code, lang, fnCount } = workerData;
const lines = code.split('\\n');
const totalLines   = lines.length;
const codeLines    = lines.filter(l => l.trim() && !l.trim().match(/^\\/\\/|^#|^\\/\\*/)).length;
const commentLines = lines.filter(l => l.trim().match(/^\\/\\/|^#|^\\/\\*|^\\*/)).length;
const blankLines   = lines.filter(l => !l.trim()).length;
// Report back timing + line metrics (full analysis runs in renderer)
parentPort.postMessage({
  done: true,
  workerMetrics: { totalLines, codeLines, commentLines, blankLines, fnCount },
  processingTimeMs: Date.now() - workerData.startTime
});
`;

// ═══════════════════════════════════════════════════════════════════
//  IPC HANDLERS
// ═══════════════════════════════════════════════════════════════════

// File I/O
ipcMain.handle('save-file', async (_, { content, defaultName }) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Translation', defaultPath: defaultName || 'translated.js',
    filters: [{ name: 'Code Files', extensions: ['*'] }]
  });
  if (!canceled && filePath) { fs.writeFileSync(filePath, content, 'utf8'); return { success: true, filePath }; }
  return { success: false };
});

ipcMain.handle('open-file-dialog', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Open Code File',
    filters: [{ name: 'Code Files', extensions: ['py','js','ts','java','cpp','c','cs','go','rs','php','rb','kt','swift','txt'] }, { name: 'All Files', extensions: ['*'] }],
    properties: ['openFile']
  });
  if (!canceled && filePaths.length > 0) {
    const content = fs.readFileSync(filePaths[0], 'utf8');
    const ext     = path.extname(filePaths[0]).slice(1);
    startFileWatcher(filePaths[0]); // auto-watch
    return { content, ext, name: path.basename(filePaths[0]), filePath: filePaths[0] };
  }
  return null;
});

// Phase 3 — Vitals
ipcMain.handle('start-vitals', () => { startMemoryMonitor(); return { ok: true }; });
ipcMain.handle('stop-vitals',  () => { stopMemoryMonitor();  return { ok: true }; });

// Phase 3 — File Watcher
ipcMain.handle('watch-file',  (_, filePath) => { startFileWatcher(filePath); return { ok: true }; });
ipcMain.handle('unwatch-file', ()           => { stopFileWatcher();          return { ok: true }; });

// Phase 3 — Background Worker analysis
ipcMain.handle('run-analysis-worker', (_, { code, lang, fnCount }) => {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SCRIPT, {
      eval: true,
      workerData: { code, lang, fnCount, startTime: Date.now() }
    });
    worker.on('message', (data) => resolve(data));
    worker.on('error',   (err)  => reject(err.message));
    worker.on('exit',    (code) => { if (code !== 0) reject(`Worker exited with code ${code}`); });
  });
});

// ═══════════════════════════════════════════════════════════════════
//  LIFECYCLE
// ═══════════════════════════════════════════════════════════════════
app.whenReady().then(() => { buildMenu(); createWindow(); app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); }); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
