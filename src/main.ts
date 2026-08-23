import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  Menu,
  desktopCapturer,
  ipcMain,
  net,
  screen,
  session,
  shell,
} from 'electron';
import { loadBackup, saveBackup } from './store';

const SITE_URL = process.env.APP_URL ?? 'https://mostrapraeu.web.app';
const ALLOWED_HOST = 'mostrapraeu.web.app';
/** Ícone do app para a janela/taskbar (Windows e X11; Wayland usa o .desktop). */
const WINDOW_ICON = path.join(__dirname, '..', 'build', 'icon.png');

/** Permissões concedidas sem prompt (o site é a origem confiável do app). */
const ALLOWED_PERMISSIONS = new Set([
  'media',
  'mediaKeySystem',
  'fullscreen',
  'pointerLock',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
]);

let mainWindow: BrowserWindow | null = null;
let pickerWindow: BrowserWindow | null = null;
let pendingShare: ((streams: Electron.Streams) => void) | null = null;
let capturedSources: Electron.DesktopCapturerSource[] = [];
let saveTimer: NodeJS.Timeout | null = null;

/* ------------------------------------------------------------------ */
/* Flags de linha de comando                                           */
/* ------------------------------------------------------------------ */

if (process.platform === 'linux') {
  // Segue a sessão do usuário (Wayland nativo com fallback X11/XWayland)
  // e habilita o capturador PipeWire usado pelo portal de telas.
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
}
// Fallback manual: DISCORDIA_DISABLE_GPU=1 ./Discordia
if (process.env.DISCORDIA_DISABLE_GPU === '1' || process.argv.includes('--discordia-no-gpu')) {
  app.disableHardwareAcceleration();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  recoverUncleanShutdown();
  void whenReady();
}

/**
 * O Chromium aborta o processo inteiro (SIGTRAP) quando o cache do service
 * worker está corrompido — nenhum handler em tempo de execução chega a
 * rodar. Marcador de desligamento limpo: se ele sobrou da execução
 * anterior, o app morreu de forma anormal (crash/kill/energia) e limpamos
 * o 'Service Worker' ANTES de abrir qualquer janela. localStorage e
 * IndexedDB (dados do usuário) não são tocados.
 */
function recoverUncleanShutdown(): void {
  try {
    const sentinel = path.join(app.getPath('userData'), '.unclean-shutdown');
    if (fs.existsSync(sentinel)) {
      fs.rmSync(path.join(app.getPath('userData'), 'Service Worker'), {
        recursive: true,
        force: true,
      });
    }
    fs.writeFileSync(sentinel, new Date().toISOString());
    app.on('will-quit', () => {
      try {
        fs.rmSync(sentinel, { force: true });
      } catch {
        /* best-effort */
      }
    });
  } catch {
    /* sem acesso ao userData: segue sem proteção */
  }
}

async function whenReady(): Promise<void> {
  await app.whenReady();
  app.setAppUserModelId('app.discordia.desktop');
  Menu.setApplicationMenu(null);
  registerSessionHandlers();
  registerIpc();
  mainWindow = createMainWindow();
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (!mainWindow && process.platform === 'darwin') mainWindow = createMainWindow();
});

/* ------------------------------------------------------------------ */
/* Janela principal                                                    */
/* ------------------------------------------------------------------ */

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    backgroundColor: '#0a0b16',
    icon: WINDOW_ICON,
    title: 'Discórdia',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  attachWebContentsHandlers(win.webContents, win);
  installFullscreenShortcuts(win);

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  scheduleBootUpdateCheck(win);
  void win.loadURL(SITE_URL).catch(() => {
    void win.loadFile(path.join(__dirname, '..', 'index.html'));
  });

  if (process.env.DISCORDIA_DEVTOOLS === '1') {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  return win;
}

/**
 * Uma vez por sessão, no primeiro carregamento do site: se a versão publicada
 * (version.txt no hosting) for mais nova que a renderizada, recarrega em
 * silêncio — antes de qualquer uso, sem derrubar nada. Offline ou fallback
 * local (sem __APP_VERSION__): ignora.
 */
function scheduleBootUpdateCheck(win: BrowserWindow): void {
  win.webContents.once('did-finish-load', () => {
    void (async () => {
      try {
        const res = await net.fetch(`${SITE_URL}/version.txt`, { cache: 'no-store' });
        if (!res.ok) return;
        const online = (await res.text()).trim();
        const local = await win.webContents.executeJavaScript('window.__APP_VERSION__', true);
        if (!online || !local || online === local) return;
      } catch {
        return; // offline ou página local: nada a fazer
      }
      if (!win.isDestroyed()) void win.loadURL(SITE_URL).catch(() => undefined);
    })();
  });
}

function isAllowedUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && url.hostname === ALLOWED_HOST;
  } catch {
    return false;
  }
}

function attachWebContentsHandlers(contents: Electron.WebContents, win: BrowserWindow): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) return { action: 'allow' };
    // Links externos (GitHub etc.) vão para o navegador do sistema.
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  contents.on('will-navigate', (event, url) => {
    if (isAllowedUrl(url)) return;
    event.preventDefault();
    if (/^https?:/i.test(url)) void shell.openExternal(url);
  });

  // Página não carregou (sem internet no boot, DNS fora etc.) → página offline.
  contents.on('did-fail-load', (_event, code, _desc, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = aborted
    void win.loadFile(path.join(__dirname, '..', 'index.html'));
  });

  contents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return;
    handleRendererCrash(win);
  });
}

/* ------------------------------------------------------------------ */
/* Recuperação de renderers que morrem repetidamente                   */
/*                                                                     */
/* Sintoma conhecido: VALIDATION_ERROR em blink.mojom.CacheStorage     */
/* logo no boot (perfil corrompido ou bug de GPU/aceleração). Sem      */
/* tratamento, o app morre antes de pintar a janela, sempre.           */
/*                                                                     */
/* Escada de recuperação:                                              */
/*  1. 3 mortes → limpa serviceworkers + cachestorage (localStorage    */
/*     e IndexedDB são preservados) e recarrega;                       */
/*  2. se continuar → reinicia uma vez com aceleração de GPU off       */
/*     (DISCORDIA_DISABLE_GPU=1);                                      */
/*  3. persistindo → exibe a página offline/erro em vez de janela      */
/*     morta, e para de recarregar em loop.                            */
/* ------------------------------------------------------------------ */

const crashTimes: number[] = [];
// Estágios já executados sobrevivem a app.relaunch() via argumentos.
const appArgs = process.argv.slice(1);
let cacheHealed = appArgs.includes('--discordia-cache-healed');
let gpuFallbackDone =
  appArgs.includes('--discordia-gpu-fallback-done') ||
  process.env.DISCORDIA_DISABLE_GPU === '1';

function relaunchArgs(extra: string[]): string[] {
  return [...appArgs.filter((a) => !a.startsWith('--discordia-')), ...extra];
}

function scheduleReload(win: BrowserWindow, delay: number): void {
  setTimeout(() => {
    if (!win.isDestroyed()) void win.loadURL(SITE_URL).catch(() => undefined);
  }, delay);
}

function handleRendererCrash(win: BrowserWindow): void {
  const now = Date.now();
  while (crashTimes.length && now - crashTimes[0] > 120_000) crashTimes.shift();
  crashTimes.push(now);

  if (!cacheHealed && crashTimes.length >= 3) {
    cacheHealed = true;
    void session.defaultSession
      .clearStorageData({ storages: ['serviceworkers', 'cachestorage'] })
      .catch(() => undefined)
      .then(() => scheduleReload(win, 500));
    return;
  }

  if (cacheHealed && !gpuFallbackDone && crashTimes.length >= 5) {
    gpuFallbackDone = true;
    app.relaunch({
      args: relaunchArgs([
        '--discordia-no-gpu',
        '--discordia-cache-healed',
        '--discordia-gpu-fallback-done',
      ]),
    });
    app.exit(0);
    return;
  }

  if (crashTimes.length >= 7) {
    void win.loadFile(path.join(__dirname, '..', 'index.html')).catch(() => undefined);
    return;
  }

  scheduleReload(win, 1200);
}

function installFullscreenShortcuts(win: BrowserWindow): void {
  const contents = win.webContents;

  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;

    if (input.key === 'F11') {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
      return;
    }

    if (input.key === 'Escape' && win.isFullScreen()) {
      // Se o site está em fullscreen via API (elemento), o Esc nativo do
      // Chromium já sai — só assumimos o modo janela quando não há elemento.
      event.preventDefault();
      void contents
        .executeJavaScript('!!document.fullscreenElement', false)
        .catch(() => false)
        .then((elementFullscreen: unknown) => {
          if (elementFullscreen !== true && !win.isDestroyed()) win.setFullScreen(false);
        });
    }
  });
}

/* ------------------------------------------------------------------ */
/* Sessão: permissões + captura de tela                                */
/* ------------------------------------------------------------------ */

function deny(share: ((streams: Electron.Streams) => void) | null): void {
  if (!share) return;
  try {
    (share as unknown as (streams: unknown) => void)(null);
  } catch {
    /* versões sem suporte a negação explícita */
  }
}

function registerSessionHandlers(): void {
  const ses = session.defaultSession;

  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });

  ses.setPermissionCheckHandler(
    (_wc, permission /*, requestingOrigin, details */) =>
      ALLOWED_PERMISSIONS.has(permission),
  );

  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (pickerWindow && !pickerWindow.isDestroyed()) {
      // Um seletor já está aberto: foca e nega a nova requisição.
      pickerWindow.focus();
      deny(callback);
      return;
    }
    openPicker(request.frame ? request : null, callback);
  }, { useSystemPicker: false });
}

async function openPicker(
  _request: unknown,
  callback: (streams: Electron.Streams) => void,
): Promise<void> {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: true,
  });
  if (!sources.length) {
    deny(callback);
    return;
  }
  capturedSources = sources;
  pendingShare = callback;

  const parent = mainWindow?.isDestroyed() ? null : mainWindow;
  const display = parent
    ? screen.getDisplayNearestPoint(parent.getBounds())
    : screen.getPrimaryDisplay();
  const { width: dw, height: dh } = display.workAreaSize;

  pickerWindow = new BrowserWindow({
    width: Math.min(860, dw - 48),
    height: Math.min(600, dh - 48),
    frame: false,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    backgroundColor: '#0a0b16',
    icon: WINDOW_ICON,
    title: 'Compartilhar tela',
    show: false,
    autoHideMenuBar: true,
    x: display.workArea.x + Math.floor((dw - Math.min(860, dw - 48)) / 2),
    y: display.workArea.y + Math.floor((dh - Math.min(600, dh - 48)) / 2),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  pickerWindow.once('ready-to-show', () => pickerWindow?.show());

  pickerWindow.on('closed', () => {
    pickerWindow = null;
    deny(pendingShare);
    pendingShare = null;
  });

  const payload = sources.map((source) => ({
    id: source.id,
    name: source.name,
    thumb: source.thumbnail.toDataURL(),
    icon: source.appIcon?.toDataURL() ?? null,
  }));

  void pickerWindow.loadFile(path.join(__dirname, '..', 'src', 'picker.html')).then(() => {
    if (pickerWindow && !pickerWindow.isDestroyed()) {
      pickerWindow.webContents.send('picker:sources', payload);
    }
  });
}

ipcMain.on('picker:select', (_event, id: string) => {
  const share = pendingShare;
  const source = capturedSources.find((s) => s.id === id);
  const win = pickerWindow;
  pickerWindow = null;
  pendingShare = null;
  capturedSources = [];
  if (win && !win.isDestroyed()) win.destroy();
  if (!share) return;
  if (!source) {
    deny(share);
    return;
  }
  // Áudio do sistema ('loopback') só existe no Windows. No Linux/Wayland o
  // portal PipeWire entrega áudio da tela quando o site pede.
  const audio: Electron.Streams['audio'] =
    process.platform === 'win32' ? 'loopback' : undefined;
  share({ video: source, ...(audio ? { audio } : {}) });
});

ipcMain.on('picker:cancel', () => {
  closePicker(true);
});

function closePicker(cancelPending: boolean): void {
  const win = pickerWindow;
  const share = pendingShare;
  pickerWindow = null;
  pendingShare = null;
  capturedSources = [];
  if (cancelPending) deny(share);
  if (win && !win.isDestroyed()) win.destroy();
}

/* ------------------------------------------------------------------ */
/* IPC do app (reload/offline + backup do localStorage)                */
/* ------------------------------------------------------------------ */

function scheduleBackup(data: Record<string, string>): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveBackup(data);
  }, 800);
}

function registerIpc(): void {
  ipcMain.handle('app:reload', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      void win.loadURL(SITE_URL).catch(() => undefined);
    }
  });

  ipcMain.handle('app:backup-localstorage', (_event, data: Record<string, string>) => {
    if (data && typeof data === 'object') scheduleBackup(data);
  });

  ipcMain.handle('app:get-backup', () => loadBackup());
}
