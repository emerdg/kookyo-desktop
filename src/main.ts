import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  Menu,
  desktopCapturer,
  dialog,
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
  'screen',
  'mediaKeySystem',
  'fullscreen',
  'pointerLock',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
]);

/** Configuração de atualização */
const UPDATE_CHECK_INTERVAL = 4 * 60 * 60 * 1000; // 4 horas
const VERSION_CHECK_TIMEOUT = 10000; // 10 segundos

let mainWindow: BrowserWindow | null = null;
let pickerWindow: BrowserWindow | null = null;
let pendingShare: ((streams: Electron.Streams) => void) | null = null;
let capturedSources: Electron.DesktopCapturerSource[] = [];
let saveTimer: NodeJS.Timeout | null = null;
let updateCheckTimer: NodeJS.Timeout | null = null;
let notifiedUpdateVersion: string | null = null;

/* ------------------------------------------------------------------ */
/* Flags de linha de comando                                           */
/* ------------------------------------------------------------------ */

if (process.platform === 'linux') {
  // Segue a sessão do usuário (Wayland nativo com fallback X11/XWayland)
  // e habilita o capturador PipeWire usado pelo portal de telas.
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer,PipeWireV2,ScreenCaptureAPI');
}
// Windows: melhora conectividade WebRTC (expõe IPs locais para ICE, ajuda com NAT/firewall)
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
  app.commandLine.appendSwitch('enable-features', 'WebRTCH264WithOpenH264FFmpeg');
  // Força uso de UDP para WebRTC (pode ajudar se TCP estiver bloqueado)
  app.commandLine.appendSwitch('force-fieldtrials', 'WebRTC-ForceUdp/Enabled/');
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

  purgeServiceWorkerCache();
  void whenReady();
}

/**
 * O Chromium termina o renderer quando o CacheStorage está corrompido
 * (VALIDATION_ERROR_UNEXPECTED_NULL_POINTER em blink.mojom.CacheStorage).
 * Apagamos o diretório inteiro do Service Worker a cada startup via fs.rmSync.
 * localStorage e IndexedDB (dados do usuário) não são tocados.
 */
function purgeServiceWorkerCache(): void {
  try {
    const swDir = path.join(app.getPath('userData'), 'Service Worker');
    if (fs.existsSync(swDir)) {
      fs.rmSync(swDir, { recursive: true, force: true });
    }
  } catch {
    /* sem acesso ao userData: segue sem proteção */
  }

  const sentinel = path.join(app.getPath('userData'), '.unclean-shutdown');
  try {
    fs.writeFileSync(sentinel, new Date().toISOString());
    app.on('will-quit', () => {
      try { fs.rmSync(sentinel, { force: true }); } catch { /* best-effort */ }
    });
  } catch {
    /* best-effort */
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
  startPeriodicUpdateCheck(win);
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
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), VERSION_CHECK_TIMEOUT);
        const res = await net.fetch(`${SITE_URL}/version.txt`, { cache: 'no-store', signal: controller.signal });
        clearTimeout(timeout);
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

/**
 * Busca a release mais recente do executável no GitHub (repo público, sem
 * autenticação; limite de 60 req/h é folgado para o intervalo de checagem).
 */
async function fetchLatestDesktopTag(): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), VERSION_CHECK_TIMEOUT);
    const res = await net.fetch('https://api.github.com/repos/emerdg/discordia_app/releases/latest', {
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) return null;
    const data = (await res.json()) as { tag_name?: string };
    const tag = data.tag_name?.trim();
    return tag && /^v\d/.test(tag) ? tag : null;
  } catch {
    return null;
  }
}

/** vX.Y.Z é mais nova que a.b.c? */
function isNewerTag(latest: string, local: string): boolean {
  const num = (t: string): number[] =>
    t.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const [l, c] = [num(latest), num(local)];
  for (let i = 0; i < 3; i += 1) {
    if ((l[i] ?? 0) !== (c[i] ?? 0)) return (l[i] ?? 0) > (c[i] ?? 0);
  }
  return false;
}

/**
 * Retorna a tag da nova versão do EXECUTÁVEL disponível, ou null.
 * Importante: compara com releases do repo desktop — a versão do SITE
 * (version.txt / __APP_VERSION__) evolui por conta própria e não significa
 * que o wrapper está desatualizado.
 */
async function checkForUpdate(): Promise<string | null> {
  const latest = await fetchLatestDesktopTag();
  if (!latest) return null;
  return isNewerTag(latest, `v${app.getVersion()}`) ? latest : null;
}

function showUpdateNotification(win: BrowserWindow, newVersion: string): void {
  if (notifiedUpdateVersion === newVersion) return; // Já notificou esta versão
  notifiedUpdateVersion = newVersion;

  win.webContents.send('update:available', {
    version: newVersion,
    currentVersion: app.getVersion(),
    downloadUrl: 'https://github.com/emerdg/discordia_app/releases/latest',
  });
}

function startPeriodicUpdateCheck(win: BrowserWindow): void {
  // Verifica imediatamente na inicialização (após carregar)
  setTimeout(async () => {
    if (win.isDestroyed()) return;
    const newVersion = await checkForUpdate();
    if (newVersion) showUpdateNotification(win, newVersion);
  }, 5000);

  // Verifica periodicamente
  updateCheckTimer = setInterval(async () => {
    if (win.isDestroyed()) {
      if (updateCheckTimer) clearInterval(updateCheckTimer);
      return;
    }
    const newVersion = await checkForUpdate();
    if (newVersion) showUpdateNotification(win, newVersion);
  }, UPDATE_CHECK_INTERVAL);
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
    console.error('Renderer process gone:', details);
    handleRendererCrash(win, details);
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
    if (!win.isDestroyed()) win.reload();
  }, delay);
}

function handleRendererCrash(win: BrowserWindow, _details?: Electron.RenderProcessGoneDetails): void {
  const now = Date.now();
  while (crashTimes.length && now - crashTimes[0] > 120_000) crashTimes.shift();
  crashTimes.push(now);

  if (!cacheHealed) {
    console.warn('Handling renderer crash: clearing cache.');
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

    // Ctrl+R / Cmd+R → recarrega a página.
    if (input.key === 'r' && (input.control || input.meta) && !input.shift && !input.alt) {
      event.preventDefault();
      win.reload();
      return;
    }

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
  let sources: Electron.DesktopCapturerSource[] = [];
  try {
    sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true,
    });
  } catch (err) {
    console.error('[Discordia] desktopCapturer.getSources failed:', err);
    deny(callback);
    return;
  }

  if (!sources.length) {
    // No Linux/Wayland, pode ser que o portal não esteja disponível ou o usuário negou
    if (process.platform === 'linux') {
      console.warn('[Discordia] Nenhuma fonte de captura disponível. Verifique se o portal de desktop (PipeWire/xdg-desktop-portal) está instalado e ativo.');
      // Envia para o picker, que exibe o erro com instruções ao usuário
      if (pickerWindow && !pickerWindow.isDestroyed()) {
        pickerWindow.webContents.send('capture:no-sources', {
          platform: 'linux',
          message: 'Nenhuma tela/janela disponível para compartilhamento. No Linux/Wayland, certifique-se de que o xdg-desktop-portal e o PipeWire estão instalados e rodando.',
        });
      }
    }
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
  // Áudio do sistema ('loopback'): Windows usa WASAPI, Linux usa PipeWire/PulseAudio
  // monitor. macOS não suporta captura de áudio do sistema via getDisplayMedia.
  const audio: Electron.Streams['audio'] =
    process.platform === 'darwin' ? undefined : 'loopback';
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
      win.reload();
    }
  });

  ipcMain.handle('app:backup-localstorage', (_event, data: Record<string, string>) => {
    if (data && typeof data === 'object') scheduleBackup(data);
  });

  ipcMain.handle('app:get-backup', () => loadBackup());

  ipcMain.handle('app:check-update', async () => {
    return await checkForUpdate();
  });

  ipcMain.handle('app:install-update', async () => {
    // Abre a página de releases no navegador do sistema
    await shell.openExternal('https://github.com/emerdg/discordia_app/releases/latest');
  });

  ipcMain.handle('app:dismiss-update', (_event, version: string) => {
    if (notifiedUpdateVersion === version) {
      notifiedUpdateVersion = null;
    }
  });

  // --- Danger Zone ---

  ipcMain.handle('app:clear-cache', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: ['Limpar', 'Cancelar'],
      defaultId: 1,
      cancelId: 1,
      title: 'Limpar cache',
      message: 'Isso vai apagar o cache do Service Worker e recarregar a página.',
    };
    const { response } = win && !win.isDestroyed()
      ? await dialog.showMessageBox(win, opts)
      : await dialog.showMessageBox(opts);
    if (response !== 0) return false;
    purgeServiceWorkerCache();
    if (win && !win.isDestroyed()) win.reload();
    return true;
  });

  ipcMain.handle('app:clear-all-data', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: ['Apagar tudo', 'Cancelar'],
      defaultId: 1,
      cancelId: 1,
      title: 'Apagar todos os dados',
      message: 'Isso vai apagar cache, backup local e recarregar. Suas preferências no site serão mantidas no navegador, mas o backup será perdido.',
    };
    const { response } = win && !win.isDestroyed()
      ? await dialog.showMessageBox(win, opts)
      : await dialog.showMessageBox(opts);
    if (response !== 0) return false;
    purgeServiceWorkerCache();
    try {
      const backupPath = path.join(app.getPath('userData'), 'storage.json');
      if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
    } catch { /* best-effort */ }
    if (session.defaultSession) {
      await session.defaultSession.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }).catch(() => {});
    }
    if (win && !win.isDestroyed()) win.reload();
    return true;
  });

  // --- Auto-start ---

  ipcMain.handle('app:get-auto-start', () => {
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle('app:set-auto-start', (_event, enabled: boolean) => {
    app.setLoginItemSettings({ openAtLogin: enabled });
    return enabled;
  });
}
