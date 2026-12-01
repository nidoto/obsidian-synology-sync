import {
  LocalFileItem,
  RemoteFileItem,
  DiffResult,
  PendingOperation,
  SyncActionItem,
  SyncIndex,
  SyncIndexEntry,
} from '../types';
import { isConflictFilePath } from './conflict-cleaner';

export const RECOVERY_SYSTEM_IGNORE_PATTERNS = [
  '.syno-recovery-backups/**',
  '.syno-sync-meta.json',
  '_synology-sync/**',
  '.syno-tree-snapshot.json',
  '.git/**',
  '__pycache__/**',
  'node_modules/**',
  '.venv/**',
];

function globToRegExpSource(pattern: string): string {
  return pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/\*\*\//g, '___SLASH_DOUBLE_STAR_SLASH___')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___SLASH_DOUBLE_STAR_SLASH___/g, '(?:/|/.*/)')
    .replace(/___DOUBLE_STAR___/g, '.*');
}

function globToRegExp(pattern: string): RegExp {
  return new RegExp(`^${globToRegExpSource(pattern)}$`);
}

export function isIgnored(path: string, ignorePatterns: string[]): boolean {
  const normalizedPath = path.replace(/\\/g, '/').replace(/^\/+/, '');
  const basename = normalizedPath.split('/').pop() || '';

  for (const pattern of ignorePatterns) {
    if (!pattern || pattern.trim() === '') continue;
    const cleanPattern = pattern.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanPattern) continue;

    // Directory patterns: e.g. "folder/**", ".git/**", ".cache/", "/archive/"
    if (cleanPattern.endsWith('/**') || cleanPattern.endsWith('/')) {
      const dirPrefix = cleanPattern.replace(/(\/\*\*|\/)$/, '');
      if (!dirPrefix) {
        continue;
      }
      const dirSource = globToRegExpSource(dirPrefix);
      // Single-segment folder rule matches at root or any nesting depth; path-qualified rule matches from vault root
      const dirRegex = dirPrefix.includes('/')
        ? new RegExp(`^${dirSource}(?:$|/)`)
        : new RegExp(`(?:^|/)${dirSource}(?:$|/)`);
      if (dirRegex.test(normalizedPath)) {
        return true;
      }
      continue;
    }

    // Wildcard patterns (*, **, ?): e.g. "*.tmp", "._*", "prefix*", "folder/*.md"
    if (cleanPattern.includes('*') || cleanPattern.includes('?')) {
      const regex = globToRegExp(cleanPattern);
      if (cleanPattern.includes('/')) {
        if (regex.test(normalizedPath)) return true;
      } else {
        if (regex.test(basename) || regex.test(normalizedPath)) return true;
      }
      continue;
    }

    // Literal exact match (no wildcards, no trailing slash)
    if (cleanPattern.includes('/')) {
      if (normalizedPath === cleanPattern) return true;
    } else {
      if (basename === cleanPattern) return true;
    }
  }
  return false;
}

const LEGACY_1970_MS_UPPER_BOUND = 1e10;
const YEAR_2000_SEC = 946684800;

/**
 * Normalize millisecond Unix timestamp to integer seconds for +-2s tolerance comparison.
 * Internal contract requires all mtime values to be in milliseconds.
 */
export function toSeconds(mtimeMs: number): number {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return 0;
  return Math.floor(mtimeMs / 1000);
}

/**
 * Detects pre-v1.3.5 seconds-as-ms legacy 1970 remote timestamps when local timestamp is modern (>= year 2000).
 */
export function isLegacy1970Timestamp(remoteMtimeMs: number, localMtimeMs: number): boolean {
  return (
    remoteMtimeMs > 0 &&
    remoteMtimeMs < LEGACY_1970_MS_UPPER_BOUND &&
    toSeconds(localMtimeMs) >= YEAR_2000_SEC
  );
}

/**
 * Checks whether a local file was edited or resized relative to its last baseline record.
 */
export function isLocalModifiedFromBaseline(
  local: Pick<LocalFileItem, 'mtime' | 'size'>,
  last: Pick<SyncIndexEntry, 'localMtime' | 'size'>
): boolean {
  const localMtimeSec = toSeconds(local.mtime);
  const lastLocalMtimeSec = toSeconds(last.localMtime);
  return Math.abs(localMtimeSec - lastLocalMtimeSec) > 2 || local.size !== last.size;
}

/** How long a locally-deleted file keeps its baseline as a tombstone before full removal. */
export const TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function shouldDropTombstone(
  entry: SyncIndexEntry | undefined,
  nowMs: number,
  retentionMs: number = TOMBSTONE_RETENTION_MS
): boolean {
  if (!entry || entry.deleted !== true) return false;
  const deletedAt = typeof entry.deletedAt === 'number' ? entry.deletedAt : 0;
  return nowMs - deletedAt > retentionMs;
}

function renameMatchKey(mtimeMs: number, size: number): string {
  return `${toSeconds(mtimeMs)}:${size}`;
}

function dirnameOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

interface RenamePair {
  oldPath: string;
  newPath: string;
}

function normalizeRelPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/** True when the remote listing still matches the baseline for this single file. */
function remoteMatchesBaseline(
  remote: RemoteFileItem,
  entry: SyncIndexEntry | undefined
): boolean {
  if (!entry || entry.deleted) return true;
  if (remote.md5 && entry.md5 && remote.md5 === entry.md5) return true;
  return (
    Math.abs(toSeconds(remote.mtime) - toSeconds(entry.remoteMtime)) <= 2 &&
    remote.size === entry.size
  );
}

/** Snapshot of every remote file (non-dir) at or below a path. */
function remoteFilesAt(
  remoteMap: Map<string, RemoteFileItem>,
  oldPath: string,
  isFolder: boolean
): RemoteFileItem[] {
  const prefix = isFolder ? `${oldPath}/` : oldPath;
  const files: RemoteFileItem[] = [];
  for (const [path, remote] of remoteMap) {
    if (isFolder ? path.startsWith(prefix) : path === oldPath) {
      files.push(remote);
    }
  }
  return files;
}

/**
 * Optimistic lock: has the NAS changed under this path since the last sync baseline?
 * A file compares its own mtime/size; a folder compares every child file plus additions
 * and deletions made by other devices.
 */
function remoteChangedSinceBaseline(
  oldPath: string,
  isFolder: boolean,
  remoteMap: Map<string, RemoteFileItem>,
  index: SyncIndex
): boolean {
  const prefix = isFolder ? `${oldPath}/` : oldPath;
  const indexed = new Map<string, SyncIndexEntry>();
  for (const [path, entry] of Object.entries(index)) {
    if (!entry || entry.deleted) continue;
    if (isFolder ? path.startsWith(prefix) : path === oldPath) {
      indexed.set(path, entry);
    }
  }
  if (indexed.size === 0) {
    // Nothing was ever synced under this path, so no concurrent change can be detected
    return false;
  }

  for (const remote of remoteFilesAt(remoteMap, oldPath, isFolder)) {
    const entry = indexed.get(remote.path);
    if (!entry) return true; // Another device added a file here
    if (!remoteMatchesBaseline(remote, entry)) return true;
    indexed.delete(remote.path);
  }

  // Anything still tracked locally was deleted on the NAS by another device
  return indexed.size > 0;
}

type RenameVerdict = 'missing' | 'safe' | 'conflict';

function evaluateRename(
  oldPath: string,
  newPath: string,
  isFolder: boolean,
  remoteMap: Map<string, RemoteFileItem>,
  index: SyncIndex
): RenameVerdict {
  const hasOld = remoteFilesAt(remoteMap, oldPath, isFolder).length > 0;
  const newPrefix = isFolder ? `${newPath}/` : newPath;
  let hasNew = false;
  for (const path of remoteMap.keys()) {
    if (isFolder ? path.startsWith(newPrefix) : path === newPath) {
      hasNew = true;
      break;
    }
  }
  if (!hasOld || hasNew) return 'missing';
  return remoteChangedSinceBaseline(oldPath, isFolder, remoteMap, index) ? 'conflict' : 'safe';
}

function isUnchangedRenameUpload(
  local: LocalFileItem | undefined,
  baseline: SyncIndexEntry | undefined
): boolean {
  if (!local || !baseline || baseline.deleted) return false;
  return !isLocalModifiedFromBaseline(local, baseline);
}

function rewriteDeletedRemoteAfterRename(
  item: SyncActionItem,
  oldPrefix: string,
  newPrefix: string
): SyncActionItem {
  const rel = item.path.slice(oldPrefix.length);
  const newPath = `${newPrefix}${rel}`;
  const oldFull = item.remote?.fullRemotePath;
  const newFull =
    oldFull && oldFull.endsWith(`/${item.path}`)
      ? `${oldFull.slice(0, oldFull.length - item.path.length)}${newPath}`
      : oldFull;
  return {
    ...item,
    path: newPath,
    remote: item.remote
      ? { ...item.remote, path: newPath, fullRemotePath: newFull || item.remote.fullRemotePath }
      : item.remote,
    reason: `${item.reason ?? 'Deleted locally'} (moved with renamed folder)`,
  };
}

/**
 * Applies a safe rename: one remote move for a folder, one for a file. Uploads for content
 * edited after the rename stay queued so they run after the move; untouched files are not
 * re-uploaded, and remote deletions follow the file to its new path.
 */
function acceptRename(
  result: DiffResult,
  oldPath: string,
  newPath: string,
  isFolder: boolean,
  localMap: Map<string, LocalFileItem>,
  remoteMap: Map<string, RemoteFileItem>,
  index: SyncIndex,
  reason: string
): void {
  if (isFolder) {
    const oldPrefix = `${oldPath}/`;
    const newPrefix = `${newPath}/`;
    result.uploads = result.uploads.filter((upload) => {
      if (!upload.path.startsWith(newPrefix)) return true;
      const baseline = index[`${oldPrefix}${upload.path.slice(newPrefix.length)}`];
      return !isUnchangedRenameUpload(upload.local, baseline);
    });
    // Files that moved keep their remote copy (dropped here); files deleted before the
    // rename must still be removed, but at the new path after the folder move.
    result.deletesRemote = result.deletesRemote.flatMap((item) => {
      if (!item.path.startsWith(oldPrefix)) return [item];
      const rel = item.path.slice(oldPrefix.length);
      if (localMap.has(`${newPrefix}${rel}`)) return [];
      return [rewriteDeletedRemoteAfterRename(item, oldPrefix, newPrefix)];
    });
    result.downloads = result.downloads.filter((item) => !item.path.startsWith(oldPrefix));
    result.folderRenames = result.folderRenames || [];
    result.folderRenames.push({
      path: newPath,
      oldPath,
      action: 'rename_remote',
      reason,
    });
    return;
  }

  const uploadIdx = result.uploads.findIndex((upload) => upload.path === newPath);
  let renamedLocal = localMap.get(newPath);
  if (uploadIdx !== -1) {
    const upload = result.uploads[uploadIdx];
    renamedLocal = renamedLocal || upload.local;
    if (isUnchangedRenameUpload(upload.local, index[oldPath])) {
      result.uploads.splice(uploadIdx, 1);
    }
  }
  result.deletesRemote = result.deletesRemote.filter((item) => item.path !== oldPath);
  result.downloads = result.downloads.filter((item) => item.path !== oldPath);
  result.renames = result.renames || [];
  result.renames.push({
    path: newPath,
    oldPath,
    action: 'rename_remote',
    local: renamedLocal,
    remote: remoteMap.get(oldPath),
    reason,
  });
}

/**
 * Concurrent NAS changes under a renamed path: never move or delete the remote copy.
 * The remote folder/file stays untouched and its content is mirrored into a local
 * `(conflict-syno-...)` copy by SyncManager, so both versions survive.
 */
function recordRenameConflict(
  result: DiffResult,
  oldPath: string,
  newPath: string,
  isFolder: boolean,
  remoteMap: Map<string, RemoteFileItem>
): void {
  const files = remoteFilesAt(remoteMap, oldPath, isFolder);
  if (files.length === 0) return;

  result.deletesRemote = result.deletesRemote.filter((item) =>
    isFolder ? !item.path.startsWith(`${oldPath}/`) : item.path !== oldPath
  );
  result.downloads = result.downloads.filter((item) =>
    isFolder ? !item.path.startsWith(`${oldPath}/`) : item.path !== oldPath
  );

  result.renameConflicts = result.renameConflicts || [];
  result.renameConflicts.push({
    path: newPath,
    oldPath,
    action: 'conflict',
    remote: isFolder ? undefined : files[0],
    remoteFiles: files,
    reason: 'Remote changed since last sync; kept both versions',
  });
}

interface RenameHandlingState {
  consumedOld: Set<string>;
  consumedNew: Set<string>;
  handledFolderPrefixes: string[];
}

function isInsideHandledFolder(path: string, state: RenameHandlingState): boolean {
  return state.handledFolderPrefixes.some(
    (prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix)
  );
}

/**
 * Uses vault rename events recorded since the previous cycle. These are authoritative:
 * callers saw the exact old -> new mapping, so no heuristic pairing is needed.
 */
function applyPendingRenameOperations(
  result: DiffResult,
  localMap: Map<string, LocalFileItem>,
  remoteMap: Map<string, RemoteFileItem>,
  index: SyncIndex,
  pendingOperations: PendingOperation[],
  state: RenameHandlingState
): void {
  const intents = pendingOperations
    .filter((op) => op.type === 'rename' && op.oldPath)
    .map((op) => ({
      oldPath: normalizeRelPath(op.oldPath as string),
      newPath: normalizeRelPath(op.path),
      declaredFolder: Boolean(op.isDir),
    }))
    .filter((intent) => intent.oldPath && intent.newPath && intent.oldPath !== intent.newPath)
    .sort(
      (a, b) =>
        Number(b.declaredFolder) - Number(a.declaredFolder) ||
        a.oldPath.length - b.oldPath.length
    );

  for (const intent of intents) {
    if (state.consumedOld.has(intent.oldPath) || state.consumedNew.has(intent.newPath)) continue;
    if (isInsideHandledFolder(intent.oldPath, state) || isInsideHandledFolder(intent.newPath, state)) {
      continue;
    }

    const hasChildFiles = [...localMap.keys()].some((path) =>
      path.startsWith(`${intent.newPath}/`)
    );
    const isFolder = intent.declaredFolder || hasChildFiles;

    // Renamed then deleted before syncing: leave it to the normal deletion path
    if (isFolder ? !hasChildFiles : !localMap.has(intent.newPath)) continue;

    const verdict = evaluateRename(intent.oldPath, intent.newPath, isFolder, remoteMap, index);
    if (verdict === 'missing') continue;

    state.consumedOld.add(intent.oldPath);
    state.consumedNew.add(intent.newPath);
    if (isFolder) {
      state.handledFolderPrefixes.push(`${intent.oldPath}/`, `${intent.newPath}/`);
    }

    if (verdict === 'conflict') {
      recordRenameConflict(result, intent.oldPath, intent.newPath, isFolder, remoteMap);
    } else {
      acceptRename(
        result,
        intent.oldPath,
        intent.newPath,
        isFolder,
        localMap,
        remoteMap,
        index,
        'Rename from vault event'
      );
    }
  }
}

/**
 * Rename/move detection runs purely on local data: last sync baseline vs current vault.
 * Remote state is only consulted afterwards to validate the old remote path (optimistic lock).
 * This is the fallback for renames performed while the plugin was not listening.
 */
function findLocalRenamePairs(
  localMap: Map<string, LocalFileItem>,
  lastSyncIndex: SyncIndex | undefined,
  consumedOld: Set<string>,
  consumedNew: Set<string>
): { filePairs: RenamePair[]; folderPairs: RenamePair[] } {
  const filePairs: RenamePair[] = [];
  const folderPairs: RenamePair[] = [];
  if (!lastSyncIndex) return { filePairs, folderPairs };

  // Paths recorded in the baseline that vanished from the vault (deleted or moved away)
  const disappeared = new Map<string, SyncIndexEntry>();
  for (const [path, entry] of Object.entries(lastSyncIndex)) {
    if (!entry || entry.deleted === true || localMap.has(path) || consumedOld.has(path)) continue;
    disappeared.set(path, entry);
  }
  if (disappeared.size === 0) return { filePairs, folderPairs };

  // Paths present in the vault without an active baseline entry (created or moved in)
  const appeared = new Map<string, LocalFileItem>();
  for (const [path, local] of localMap.entries()) {
    const entry = lastSyncIndex[path];
    if (entry && entry.deleted !== true) continue;
    if (consumedNew.has(path)) continue;
    appeared.set(path, local);
  }
  if (appeared.size === 0) return { filePairs, folderPairs };

  const groupByKey = <T>(entries: Iterable<[string, T]>, keyOf: (value: T) => string) => {
    const map = new Map<string, string[]>();
    for (const [path, value] of entries) {
      const key = keyOf(value);
      const bucket = map.get(key);
      if (bucket) {
        bucket.push(path);
      } else {
        map.set(key, [path]);
      }
    }
    return map;
  };

  const disappearedByKey = groupByKey(disappeared, (entry) =>
    renameMatchKey(entry.localMtime, entry.size)
  );
  const appearedByKey = groupByKey(appeared, (file) => renameMatchKey(file.mtime, file.size));

  // File-level pairing: identical size + second-precision mtime, strictly one-to-one
  for (const [key, oldPaths] of disappearedByKey) {
    if (oldPaths.length !== 1) continue;
    const newPaths = appearedByKey.get(key);
    if (!newPaths || newPaths.length !== 1) continue;
    filePairs.push({ oldPath: oldPaths[0], newPath: newPaths[0] });
  }
  if (filePairs.length === 0) return { filePairs, folderPairs };

  // Folder-level detection: anchor on identical files, then require the remaining entries
  // to keep their relative names so a renamed+edited file does not break the batch move.
  const relPathsByDir = (paths: Iterable<string>) => {
    const map = new Map<string, Set<string>>();
    for (const path of paths) {
      const dir = dirnameOf(path);
      if (!dir) continue;
      const set = map.get(dir) ?? new Set<string>();
      set.add(basenameOf(path));
      map.set(dir, set);
    }
    return map;
  };

  const dirMapping = new Map<string, string | null>();
  for (const pair of filePairs) {
    const oldDir = dirnameOf(pair.oldPath);
    const newDir = dirnameOf(pair.newPath);
    if (!oldDir || !newDir || oldDir === newDir) continue;
    if (basenameOf(pair.oldPath) !== basenameOf(pair.newPath)) {
      dirMapping.set(oldDir, null);
      continue;
    }
    const existing = dirMapping.get(oldDir);
    if (existing === undefined) {
      dirMapping.set(oldDir, newDir);
    } else if (existing !== newDir) {
      // One old directory must map onto exactly one new directory
      dirMapping.set(oldDir, null);
    }
  }

  const oldRels = relPathsByDir(disappeared.keys());
  const newRels = relPathsByDir(appeared.keys());

  const candidates: RenamePair[] = [];
  for (const [oldDir, newDir] of dirMapping) {
    if (!newDir) continue;
    const oldSet = oldRels.get(oldDir);
    const newSet = newRels.get(newDir);
    if (!oldSet || !newSet) continue;
    let shared = 0;
    for (const rel of oldSet) {
      if (newSet.has(rel)) shared++;
    }
    // At least half of the smaller side must still share the same relative name
    if (shared * 2 < Math.min(oldSet.size, newSet.size)) continue;
    candidates.push({ oldPath: oldDir, newPath: newDir });
  }
  if (candidates.length === 0) return { filePairs, folderPairs };

  // Keep only the shallowest folder pair; nested pairs ride along with their ancestor move
  candidates.sort((a, b) => a.oldPath.length - b.oldPath.length);
  const acceptedMapping = new Map<string, string>();
  const usedNewDirs = new Set<string>();
  for (const pair of candidates) {
    if (acceptedMapping.get(dirnameOf(pair.oldPath)) === dirnameOf(pair.newPath)) continue;
    if (usedNewDirs.has(pair.newPath)) continue;
    acceptedMapping.set(pair.oldPath, pair.newPath);
    usedNewDirs.add(pair.newPath);
    folderPairs.push(pair);
  }

  return { filePairs, folderPairs };
}

/**
 * Converts locally-detected renames into remote actions with the same optimistic lock used
 * for vault events: move only when the NAS copy is unchanged since the last baseline.
 */
function detectLocalRenames(
  result: DiffResult,
  localMap: Map<string, LocalFileItem>,
  remoteMap: Map<string, RemoteFileItem>,
  lastSyncIndex: SyncIndex | undefined,
  state: RenameHandlingState
): void {
  if (!lastSyncIndex) return;

  const { filePairs, folderPairs } = findLocalRenamePairs(
    localMap,
    lastSyncIndex,
    state.consumedOld,
    state.consumedNew
  );

  for (const pair of folderPairs) {
    if (state.consumedOld.has(pair.oldPath) || state.consumedNew.has(pair.newPath)) continue;
    if (isInsideHandledFolder(pair.oldPath, state) || isInsideHandledFolder(pair.newPath, state)) {
      continue;
    }
    const verdict = evaluateRename(pair.oldPath, pair.newPath, true, remoteMap, lastSyncIndex);
    if (verdict === 'missing') continue;

    state.consumedOld.add(pair.oldPath);
    state.consumedNew.add(pair.newPath);
    state.handledFolderPrefixes.push(`${pair.oldPath}/`, `${pair.newPath}/`);

    if (verdict === 'conflict') {
      recordRenameConflict(result, pair.oldPath, pair.newPath, true, remoteMap);
    } else {
      acceptRename(
        result,
        pair.oldPath,
        pair.newPath,
        true,
        localMap,
        remoteMap,
        lastSyncIndex,
        'Folder rename detected from local changes'
      );
    }
  }

  for (const pair of filePairs) {
    if (state.consumedOld.has(pair.oldPath) || state.consumedNew.has(pair.newPath)) continue;
    if (isInsideHandledFolder(pair.oldPath, state) || isInsideHandledFolder(pair.newPath, state)) {
      continue;
    }
    if (!localMap.has(pair.newPath)) continue;

    const verdict = evaluateRename(pair.oldPath, pair.newPath, false, remoteMap, lastSyncIndex);
    if (verdict === 'missing') continue;

    state.consumedOld.add(pair.oldPath);
    state.consumedNew.add(pair.newPath);

    if (verdict === 'conflict') {
      recordRenameConflict(result, pair.oldPath, pair.newPath, false, remoteMap);
    } else {
      acceptRename(
        result,
        pair.oldPath,
        pair.newPath,
        false,
        localMap,
        remoteMap,
        lastSyncIndex,
        'Rename detected from local changes'
      );
    }
  }
}

function pushDivergence(
  result: DiffResult,
  path: string,
  local: LocalFileItem,
  remote: RemoteFileItem,
  reason: string
): void {
  // Never generate nested "(conflict-syno-A) (conflict-syno-B)" copies on existing conflict files
  if (isConflictFilePath(path)) {
    const localSec = toSeconds(local.mtime);
    const remoteSec = toSeconds(remote.mtime);
    if (localSec > remoteSec || (localSec === remoteSec && local.size >= remote.size)) {
      result.uploads.push({
        path,
        action: 'upload',
        local,
        remote,
        reason: 'Converge conflict copy without nesting',
      });
    } else {
      result.downloads.push({
        path,
        action: 'download',
        local,
        remote,
        reason: 'Converge conflict copy without nesting',
      });
    }
    return;
  }

  result.conflicts.push({ path, action: 'conflict', local, remote, reason });
}

export function computeDiff(
  localFiles: LocalFileItem[],
  remoteFiles: RemoteFileItem[],
  ignorePatterns: string[],
  lastSyncIndex?: SyncIndex,
  pendingOperations?: PendingOperation[],
  options?: { remoteFromSnapshot?: boolean }
): DiffResult {
  const result: DiffResult = {
    uploads: [],
    downloads: [],
    conflicts: [],
    deletesRemote: [],
    deletesLocal: [],
    renames: [],
    folderRenames: [],
    renameConflicts: [],
    snapshotConflicts: [],
    skips: [],
  };

  const localMap = new Map<string, LocalFileItem>();
  for (const f of localFiles) {
    if (!isIgnored(f.path, ignorePatterns)) {
      localMap.set(f.path, f);
    }
  }

  const remoteMap = new Map<string, RemoteFileItem>();
  for (const f of remoteFiles) {
    if (!f.isdir && !isIgnored(f.path, ignorePatterns)) {
      remoteMap.set(f.path, f);
    }
  }

  // 1. Process Local Files
  for (const [path, local] of localMap.entries()) {
    const remote = remoteMap.get(path);
    const lastEntry = lastSyncIndex?.[path];
    // Tombstoned entries mean the file was deleted locally; treat as no baseline so a
    // re-created local file is uploaded instead of being judged against stale data
    const last = lastEntry?.deleted ? undefined : lastEntry;

    if (!remote) {
      // Local exists, Remote does not exist
      if (last) {
        const localModified = isLocalModifiedFromBaseline(local, last);

        if (!localModified) {
          if (options?.remoteFromSnapshot) {
            // Snapshot may be stale after NAS-side web edits: never delete the local note.
            // Preserve it as a conflict copy and let the caller re-verify remote state.
            result.snapshotConflicts = result.snapshotConflicts || [];
            result.snapshotConflicts.push({
              path,
              action: 'conflict',
              local,
              reason: 'Remote listing from cloud snapshot is missing this file',
            });
          } else {
            result.deletesLocal.push({ path, action: 'delete_local', local, reason: 'Deleted on remote' });
          }
        } else {
          result.uploads.push({ path, action: 'upload', local, reason: 'Modified locally after remote deletion' });
        }
      } else {
        result.uploads.push({ path, action: 'upload', local, reason: 'New local file' });
      }
    } else {
      // Both Local and Remote exist
      if (local.md5 && remote.md5 && local.md5 === remote.md5) {
        result.skips.push({ path, action: 'skip', local, remote, reason: 'Identical MD5' });
        continue;
      }

      const localMtimeSec = toSeconds(local.mtime);
      const remoteMtimeSec = toSeconds(remote.mtime);

      if (last) {
        // Auto-heal unchanged <= v1.3.4 1970 NAS timestamps instead of triggering false downloads/conflicts
        if (isLegacy1970Timestamp(remote.mtime, local.mtime) && remote.size === last.size) {
          result.uploads.push({
            path,
            action: 'upload',
            local,
            remote,
            reason: 'Repair legacy 1970 remote timestamp',
          });
          continue;
        }

        // 3-way comparison against last sync baseline
        const lastRemoteMtimeSec = toSeconds(last.remoteMtime);

        const localChanged =
          isLocalModifiedFromBaseline(local, last) &&
          !(local.md5 && last.md5 && local.md5 === last.md5);

        const remoteChanged =
          (Math.abs(remoteMtimeSec - lastRemoteMtimeSec) > 2 || remote.size !== last.size) &&
          !(remote.md5 && last.md5 && remote.md5 === last.md5);

        if (!localChanged && !remoteChanged) {
          result.skips.push({ path, action: 'skip', local, remote, reason: 'Neither modified since last sync' });
        } else if (localChanged && !remoteChanged) {
          result.uploads.push({ path, action: 'upload', local, remote, reason: 'Local modified since last sync' });
        } else if (!localChanged && remoteChanged) {
          result.downloads.push({ path, action: 'download', local, remote, reason: 'Remote modified since last sync' });
        } else {
          if (Math.abs(localMtimeSec - remoteMtimeSec) <= 2 && local.size === remote.size) {
            result.skips.push({ path, action: 'skip', local, remote, reason: 'Both modified to identical size and timestamp' });
          } else {
            pushDivergence(result, path, local, remote, 'Concurrent modification on both sides');
          }
        }
      } else {
        // Fallback: 2-way comparison (first sync without index)
        if (isLegacy1970Timestamp(remote.mtime, local.mtime)) {
          result.uploads.push({
            path,
            action: 'upload',
            local,
            remote,
            reason: 'Repair legacy 1970 remote timestamp',
          });
        } else if (localMtimeSec > remoteMtimeSec + 2) {
          result.uploads.push({ path, action: 'upload', local, remote, reason: 'Local newer' });
        } else if (remoteMtimeSec > localMtimeSec + 2) {
          result.downloads.push({ path, action: 'download', local, remote, reason: 'Remote newer' });
        } else {
          if (local.md5 && remote.md5) {
            pushDivergence(result, path, local, remote, 'Concurrent modification');
          } else {
            if (local.size !== remote.size) {
              pushDivergence(result, path, local, remote, 'Concurrent modification');
            } else {
              result.skips.push({ path, action: 'skip', local, remote, reason: 'Same mtime and size (assumed unchanged)' });
            }
          }
        }
      }
    }
  }

  // 2. Process Remote-only Files
  for (const [path, remote] of remoteMap.entries()) {
    if (localMap.has(path)) continue;
    const last = lastSyncIndex?.[path];

    if (last?.deleted) {
      // Tombstone still active: keep propagating the local deletion instead of resurrecting it
      result.deletesRemote.push({ path, action: 'delete_remote', remote, reason: 'Tombstoned local deletion' });
      continue;
    }

    if (last?.preservedRemote) {
      // Remote copy deliberately kept after a rename conflict; leave it untouched on both sides
      continue;
    }

    if (last) {
      const remoteMtimeSec = toSeconds(remote.mtime);
      const lastRemoteMtimeSec = toSeconds(last.remoteMtime);
      const remoteModified = Math.abs(remoteMtimeSec - lastRemoteMtimeSec) > 2 || remote.size !== last.size;

      if (!remoteModified) {
        result.deletesRemote.push({ path, action: 'delete_remote', remote, reason: 'Deleted on local' });
      } else {
        result.downloads.push({ path, action: 'download', remote, reason: 'Modified on remote after local deletion' });
      }
    } else {
      result.downloads.push({ path, action: 'download', remote, reason: 'New remote file' });
    }
  }

  const renameState: RenameHandlingState = {
    consumedOld: new Set<string>(),
    consumedNew: new Set<string>(),
    handledFolderPrefixes: [],
  };

  if (pendingOperations && pendingOperations.length > 0) {
    applyPendingRenameOperations(
      result,
      localMap,
      remoteMap,
      lastSyncIndex || {},
      pendingOperations,
      renameState
    );
  }
  detectLocalRenames(result, localMap, remoteMap, lastSyncIndex, renameState);

  return result;
}

export function normalizeRemoteScope(remotePath: string | undefined): string {
  return (remotePath || '').trim().replace(/\/+$/, '');
}

export function resolveSyncIndexForScope(
  savedIndex: SyncIndex | undefined,
  savedScope: string | undefined,
  currentRemotePath: string | undefined
): { syncIndex: SyncIndex; scope: string; reset: boolean } {
  const currentScope = normalizeRemoteScope(currentRemotePath);
  const cleanSavedScope = normalizeRemoteScope(savedScope);
  if (cleanSavedScope && cleanSavedScope !== currentScope) {
    return { syncIndex: {}, scope: currentScope, reset: true };
  }
  return { syncIndex: savedIndex || {}, scope: currentScope, reset: false };
}

export function shouldResetLegacyIndex(
  savedIndex: SyncIndex | undefined,
  savedScope: string | undefined
): boolean {
  const hasEntries = Boolean(savedIndex && Object.keys(savedIndex).length > 0);
  const hasScope = normalizeRemoteScope(savedScope).length > 0;
  return hasEntries && !hasScope;
}

export function isSuspiciousMassLocalDeletion(
  remoteFileCount: number,
  trackedLocalCount: number,
  deletesLocalCount: number
): boolean {
  return remoteFileCount === 0 && trackedLocalCount >= 2 && deletesLocalCount >= trackedLocalCount;
}
