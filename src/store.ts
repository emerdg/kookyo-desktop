import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

/**
 * Backup opcional do localStorage do site em um arquivo JSON dentro do
 * userData (~/.config/discordia-desktop/storage.json). O localStorage da
 * partição já sobrevive entre sessões; este arquivo é uma segunda linha de
 * defesa (e permite inspecionar/restaurar dados manualmente).
 */

let cachedPath: string | null = null;

function filePath(): string {
  if (!cachedPath) cachedPath = path.join(app.getPath('userData'), 'storage.json');
  return cachedPath;
}

export function loadBackup(): Record<string, string> {
  try {
    const raw = fs.readFileSync(filePath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const ls = (parsed as { localStorage?: unknown }).localStorage;
      if (ls && typeof ls === 'object' && !Array.isArray(ls)) {
        return ls as Record<string, string>;
      }
    }
  } catch {
    /* arquivo ausente ou inválido */
  }
  return {};
}

export function saveBackup(data: Record<string, string>): void {
  try {
    const file = filePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ savedAt: new Date().toISOString(), localStorage: data }, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch {
    /* sem permissão/disco cheio: backup é best-effort */
  }
}
