import { contextBridge, ipcRenderer } from 'electron';

/** Forma da ponte exposta abaixo — disponível nas páginas do app e do site. */
declare global {
  interface Window {
    discordia?: {
      reload(): Promise<void>;
      saveBackup(data: Record<string, string>): Promise<void>;
      getBackup(): Promise<Record<string, string>>;
      checkUpdate(): Promise<string | null>;
      installUpdate(): Promise<void>;
      dismissUpdate(version: string): Promise<void>;
      onSources(cb: (sources: PickerSource[]) => void): void;
      onNoCaptureSources(cb: (info: { platform: string; message: string }) => void): void;
      selectSource(id: string): void;
      cancelPicker(): void;
      onUpdateAvailable(cb: (info: { version: string; currentVersion: string; downloadUrl: string }) => void): void;
      clearCache(): Promise<boolean>;
      clearAllData(): Promise<boolean>;
      getAutoStart(): Promise<boolean>;
      setAutoStart(enabled: boolean): Promise<boolean>;
    };
  }
}

/**
 * Ponte mínima exposta ao renderer como window.discordia.
 * - picker.html: recebe fontes e responde a seleção/cancelamento.
 * - site + página offline: reload controlado e backup do localStorage.
 */
contextBridge.exposeInMainWorld('discordia', {
  reload: (): Promise<void> => ipcRenderer.invoke('app:reload'),
  saveBackup: (data: Record<string, string>): Promise<void> =>
    ipcRenderer.invoke('app:backup-localstorage', data),
  getBackup: (): Promise<Record<string, string>> => ipcRenderer.invoke('app:get-backup'),
  checkUpdate: (): Promise<string | null> => ipcRenderer.invoke('app:check-update'),
  installUpdate: (): Promise<void> => ipcRenderer.invoke('app:install-update'),
  dismissUpdate: (version: string): Promise<void> => ipcRenderer.invoke('app:dismiss-update', version),
  onSources: (cb: (sources: PickerSource[]) => void): void => {
    ipcRenderer.on('picker:sources', (_event, sources) => cb(sources));
  },
  onNoCaptureSources: (cb: (info: { platform: string; message: string }) => void): void => {
    ipcRenderer.on('capture:no-sources', (_event, info) => cb(info));
  },
  selectSource: (id: string): void => ipcRenderer.send('picker:select', id),
  cancelPicker: (): void => ipcRenderer.send('picker:cancel'),
  onUpdateAvailable: (cb: (info: { version: string; currentVersion: string; downloadUrl: string }) => void): void => {
    ipcRenderer.on('update:available', (_event, info) => cb(info));
  },

  // Danger Zone
  clearCache: (): Promise<boolean> => ipcRenderer.invoke('app:clear-cache'),
  clearAllData: (): Promise<boolean> => ipcRenderer.invoke('app:clear-all-data'),

  // Auto-start
  getAutoStart: (): Promise<boolean> => ipcRenderer.invoke('app:get-auto-start'),
  setAutoStart: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke('app:set-auto-start', enabled),
});

export interface PickerSource {
  id: string;
  name: string;
  thumb: string;
  icon: string | null;
}

/* ------------------------------------------------------------------ */
/* Site (http/https): overlay de offline + backup do localStorage      */
/* Páginas locais (file://) gerenciam a própria UI.                    */
/* ------------------------------------------------------------------ */

function ensureOverlay(): { show: (visible: boolean) => void } {
  const style = document.createElement('style');
  style.textContent = `
    #discordia-offline-overlay {
      position: fixed; inset: 0; z-index: 2147483647;
      display: none; align-items: center; justify-content: center;
      background: rgba(5, 6, 12, 0.94);
      color: #eef0ff; font-family: Inter Variable, system-ui, sans-serif;
    }
    #discordia-offline-overlay[data-visible="true"] { display: flex; }
    #discordia-offline-overlay .box {
      text-align: center; padding: 40px 48px; max-width: 460px;
      background: #121423; border: 1px solid #262a42; border-radius: 16px;
    }
    #discordia-offline-overlay .emoji { font-size: 44px; margin-bottom: 12px; }
    #discordia-offline-overlay p { margin: 0 0 20px; line-height: 1.5; color: #b9bede; }
    #discordia-offline-overlay button {
      border: 0; cursor: pointer; padding: 10px 22px; border-radius: 10px;
      font-weight: 600; color: #fff;
      background: linear-gradient(135deg, #6c7bff, #a855f7);
    }
  `;
  document.head.appendChild(style);

  const overlay = document.createElement('div');
  overlay.id = 'discordia-offline-overlay';
  overlay.innerHTML = `
    <div class="box">
      <div class="emoji">📡</div>
      <p>Sem conexão. Verifique sua internet e tente novamente.</p>
      <button type="button">Tentar novamente</button>
    </div>
  `;
  document.body.appendChild(overlay);

  const show = (visible: boolean) => overlay.setAttribute('data-visible', String(visible));

  overlay.querySelector('button')?.addEventListener('click', () => {
    void ipcRenderer.invoke('app:reload');
  });

  return { show };
}

function startOfflineWatcher(): void {
  let overlay: { show: (v: boolean) => void } | null = null;

  const sync = () => {
    if (navigator.onLine) {
      overlay?.show(false);
      return;
    }
    if (!overlay && document.body) overlay = ensureOverlay();
    overlay?.show(true);
  };

  window.addEventListener('offline', sync);
  window.addEventListener('online', sync);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sync, { once: true });
  } else {
    sync();
  }
}

function collectLocalStorage(): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key !== null) out[key] = localStorage.getItem(key) ?? '';
  }
  return out;
}

async function startBackup(): Promise<void> {
  try {
    // Restaura o backup só quando o localStorage está vazio (perfil novo,
    // cache limpo), para nunca sobrescrever dados mais recentes do site.
    const backup = await ipcRenderer.invoke('app:get-backup');
    if (localStorage.length === 0 && Object.keys(backup ?? {}).length > 0) {
      for (const [key, value] of Object.entries(backup as Record<string, string>)) {
        localStorage.setItem(key, value);
      }
    }
  } catch {
    /* backup indisponível: segue com o que houver */
  }

  const push = () => {
    try {
      void ipcRenderer.invoke('app:backup-localstorage', collectLocalStorage());
    } catch {
      /* noop */
    }
  };

  window.addEventListener('pagehide', push);
  setInterval(push, 30_000);
}

if (location.protocol === 'http:' || location.protocol === 'https:') {
  startOfflineWatcher();
  void startBackup();
  setupUpdateNotification();
}

function setupUpdateNotification(): void {
  let dismissedVersion: string | null = null;
  try {
    dismissedVersion = sessionStorage.getItem('discordia-dismissed-update');
  } catch {
    /* ignore */
  }

  window.discordia?.onUpdateAvailable((info) => {
    if (dismissedVersion === info.version) return;

    const existing = document.getElementById('discordia-update-banner');
    if (existing) existing.remove();

    const banner = document.createElement('div');
    banner.id = 'discordia-update-banner';
    banner.style.cssText = `
      position: fixed;
      bottom: 20px;
      right: 20px;
      z-index: 2147483646;
      background: #121423;
      border: 1px solid #262a42;
      border-radius: 12px;
      padding: 16px 20px;
      max-width: 380px;
      box-shadow: 0 8px 32px rgba(0,0,0,0.4);
      font-family: Inter Variable, Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #eef0ff;
      animation: slideIn 0.3s ease;
    `;
    banner.innerHTML = `
      <style>
        @keyframes slideIn { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
        #discordia-update-banner .title { font-weight: 600; font-size: 14px; margin-bottom: 6px; }
        #discordia-update-banner .desc { font-size: 13px; color: #b9bede; margin-bottom: 12px; }
        #discordia-update-banner .actions { display: flex; gap: 8px; }
        #discordia-update-banner button {
          border: 0; cursor: pointer; padding: 8px 16px; border-radius: 8px;
          font-weight: 600; font-size: 13px; color: #fff;
        }
        #discordia-update-banner .btn-primary {
          background: linear-gradient(135deg, #6c7bff, #a855f7);
        }
        #discordia-update-banner .btn-secondary {
          background: rgba(255,255,255,0.1);
          color: #b9bede;
        }
        #discordia-update-banner .btn-secondary:hover { background: rgba(255,255,255,0.15); }
      </style>
      <div class="title">🔔 Atualização disponível: v${info.version}</div>
      <div class="desc">Uma nova versão do Discórdia está disponível. Atualize para obter melhorias e correções.</div>
      <div class="actions">
        <button class="btn-primary" id="discordia-update-install">Atualizar agora</button>
        <button class="btn-secondary" id="discordia-update-dismiss">Depois</button>
      </div>
    `;

    document.body.appendChild(banner);

    banner.querySelector('#discordia-update-install')?.addEventListener('click', async () => {
      try {
        await window.discordia?.installUpdate();
        banner.remove();
      } catch {
        /* ignore */
      }
    });

    banner.querySelector('#discordia-update-dismiss')?.addEventListener('click', () => {
      dismissedVersion = info.version;
      try {
        sessionStorage.setItem('discordia-dismissed-update', info.version);
      } catch {
        /* ignore */
      }
      banner.remove();
    });
  });
}
