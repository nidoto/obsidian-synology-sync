import { RemoteFileItem, SyncIndex } from '../types';

/** Snapshot entry matching the standalone generator script (mtime in seconds). */
export interface CloudSnapshotEntry {
  path: string;
  size: number;
  mtime: number;
  isdir: boolean;
}

function normalizeMtimeMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value < 1e11 ? Math.floor(value * 1000) : Math.floor(value);
}

export function serializeCloudSnapshot(entries: CloudSnapshotEntry[]): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify(entries)).buffer;
}

/** Accepts the bare-array format (generator script) as well as the legacy { version, files } payload. */
export function parseCloudSnapshot(text: string): CloudSnapshotEntry[] | null {
  const raw = text.replace(/^\uFEFF/, '').trim();
  console.log(
    `[SynologySync] Cloud snapshot payload (${raw.length} chars):`,
    raw
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (parseErr) {
    console.error(
      '[SynologySync] Cloud snapshot JSON.parse failed:',
      parseErr,
      'First 200 chars:',
      raw.slice(0, 200)
    );
    return null;
  }

  let rawEntries: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rawEntries = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const files = (parsed as { files?: unknown }).files;
    if (Array.isArray(files)) {
      rawEntries = files;
    }
  }

  if (!rawEntries) {
    console.error(
      '[SynologySync] Cloud snapshot format not recognized (expected [...] or { files: [...] }):',
      parsed && typeof parsed === 'object' ? Object.keys(parsed as object) : parsed
    );
    return null;
  }

  const entries: CloudSnapshotEntry[] = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i] as Partial<CloudSnapshotEntry> | null;
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      !entry.path ||
      typeof entry.size !== 'number' ||
      typeof entry.mtime !== 'number'
    ) {
      console.error(
        `[SynologySync] Cloud snapshot entry #${i} invalid:`,
        entry
      );
      return null;
    }
    entries.push({
      path: entry.path,
      size: entry.size,
      mtime: entry.mtime,
      isdir: entry.isdir === true,
    });
  }

  console.log(`[SynologySync] 云端快照解析成功，共计 ${entries.length} 项`);
  return entries;
}

export function entriesToRemoteFiles(
  entries: CloudSnapshotEntry[],
  remoteRoot: string
): RemoteFileItem[] {
  const root = remoteRoot.replace(/\/+$/, '');
  return entries.map((entry) => ({
    path: entry.path,
    fullRemotePath: `${root}/${entry.path}`,
    isdir: entry.isdir,
    mtime: normalizeMtimeMs(entry.mtime),
    size: entry.size,
  }));
}

/** Builds the snapshot payload from a post-sync index (tombstones excluded, mtime in seconds). */
export function snapshotEntriesFromIndex(index: SyncIndex): CloudSnapshotEntry[] {
  const entries: CloudSnapshotEntry[] = [];
  for (const [path, entry] of Object.entries(index)) {
    if (!entry || entry.deleted) continue;
    entries.push({
      path,
      size: entry.size,
      mtime:
        Number.isFinite(entry.remoteMtime) && entry.remoteMtime > 0
          ? Math.floor(entry.remoteMtime / 1000)
          : 0,
      isdir: false,
    });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

/**
 * Safety guard: a snapshot claiming far fewer files than the vault/baseline expects
 * may be stale (e.g. NAS wiped via DSM web UI), so the caller should fall back to a
 * full List API scan before taking destructive actions.
 */
export function isCloudSnapshotSuspicious(
  remoteFileCount: number,
  expectedFileCount: number
): boolean {
  if (expectedFileCount <= 0) return false;
  return remoteFileCount < expectedFileCount * 0.1;
}
