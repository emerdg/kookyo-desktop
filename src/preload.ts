import { contextBridge, ipcRenderer } from 'electron';

/**
 * Ponte mínima exposta ao renderer como window.discordia.
 * - picker.html: recebe fontes e responde a seleção/cancelamento.
 * - site + página offline: reload controlado e backup do localStorage.
 */
const isPicker=location.protocol==='file:'&&location.pathname.endsWith('/src/picker.html');
const isOffline=location.protocol==='file:'&&location.pathname.endsWith('/index.html');
if(isPicker)contextBridge.exposeInMainWorld('discordia',{
 onSources:(cb:(sources:PickerSource[])=>void)=>{ipcRenderer.on('picker:sources',(_event,sources)=>cb(sources));},
 selectSource:(id:string)=>{if(typeof id==='string'&&id.length<=512)ipcRenderer.send('picker:select',id);},
 cancelPicker:()=>ipcRenderer.send('picker:cancel'),
});
else if(location.protocol==='https:'||isOffline)contextBridge.exposeInMainWorld('discordia',{
 oauthBegin:()=>ipcRenderer.invoke('auth:begin'),
 oauthOpen:(id:string,url:string)=>ipcRenderer.invoke('auth:open',id,url),
 oauthWait:(id:string)=>ipcRenderer.invoke('auth:wait',id),
 oauthCancel:(id:string)=>ipcRenderer.invoke('auth:cancel',id),
 reload:():Promise<void>=>ipcRenderer.invoke('app:reload'),
 saveBackup:(data:Record<string,string>):Promise<void>=>ipcRenderer.invoke('app:backup-localstorage',data),
 getBackup:():Promise<Record<string,string>>=>ipcRenderer.invoke('app:get-backup'),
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
  // Account-scoped data stays in Chromium's own profile; never back up Auth tokens.
  if(localStorage.getItem('discordia:account-owner'))return out;
  for(const key of ['discordia:prefs','discordia:rooms','discordia:user-sections']){
    const value=localStorage.getItem(key);if(value!==null)out[key]=value;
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

if (location.protocol === 'https:') {
  startOfflineWatcher();
  void startBackup();
}
