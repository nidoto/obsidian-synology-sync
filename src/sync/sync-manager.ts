import {
  CLOUD_SNAPSHOT_FILE_NAME,
  CLOUD_SNAPSHOT_FOLDER_NAME,
  DiffResult,
  SyncActionItem,
  SyncIndex,
} from '../types';
import { SynologyApiClient } from '../syno/api-client';
import { buffersEqual, stripConflictSuffixes } from './conflict-cleaner';
import { isLegacy1970Timestamp } from './diff-engine';
import { serializeCloudSnapshot, snapshotEntriesFromIndex } from './cloud-snapshot';


export interface VaultAdapter {
  readBinary(path: string): Promise<ArrayBuffer>;
  /**
   * Write binary content while attempting to preserve desired mtime,
   * and return the actual local file mtime (ms) recorded by the filesystem.
   */
  writeBinaryAtomic(path: string, content: ArrayBuffer, mtime?: number): Promise<number>;
  deleteFile(path: string): Promise<void>;
}

export interface SyncReport {
  uploadedCount: number;
  downloadedCount: number;
  conflictCount: number;
  renamedCount: number;
  deletedRemoteCount: number;
  deletedLocalCount: number;
  errors: Array<{ path: string; error: string }>;
  updatedIndex?: SyncIndex;
}

export type SyncProgressPhase = 'rename' | 'upload' | 'download' | 'conflict' | 'delete';

export interface SyncProgress {
  phase: SyncProgressPhase;
  path: string;
}

export type SyncProgressCallback = (progress: SyncProgress) => void;

const CONCURRENCY_LIMIT = 3;
const LARGE_FILE_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MB

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function splitRelPath(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? { dir: '', name: path } : { dir: path.slice(0, idx), name: path.slice(idx + 1) };
}

function makeConflictName(fileName: string, timestamp: string): string {
  const extIdx = fileName.lastIndexOf('.');
  const base = extIdx > 0 ? fileName.slice(0, extIdx) : fileName;
  const ext = extIdx > 0 ? fileName.slice(extIdx) : '';
  return `${base} (conflict-syno-${timestamp})${ext}`;
}

async function runConcurrent<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item !== undefined) {
        await fn(item);
      }
    }
  });
  await Promise.all(workers);
}

export class SyncManager {
  private client: SynologyApiClient;
  private vault: VaultAdapter;
  private remoteRoot: string;
  private currentIndex: SyncIndex;
  private isRunning: boolean = false;

  constructor(
    client: SynologyApiClient,
    vault: VaultAdapter,
    remoteRoot: string,
    currentIndex?: SyncIndex
  ) {
    this.client = client;
    this.vault = vault;
    this.remoteRoot = remoteRoot.replace(/\/+$/, '');
    this.currentIndex = currentIndex ? { ...currentIndex } : {};
  }

  /**
   * Moves/renames a remote entry so `oldFullRemotePath` becomes `newRelativePath` under the
   * vault root. Cross-folder moves use CopyMove; basename changes use FileStation.Rename.
   */
  async renameRemote(oldFullRemotePath: string, newRelativePath: string): Promise<void> {
    const cleanRel = newRelativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const slashIdx = cleanRel.lastIndexOf('/');
    const relDir = slashIdx !== -1 ? cleanRel.slice(0, slashIdx) : '';
    const newName = slashIdx !== -1 ? cleanRel.slice(slashIdx + 1) : cleanRel;

    const oldSlashIdx = oldFullRemotePath.lastIndexOf('/');
    const oldDir = oldSlashIdx !== -1 ? oldFullRemotePath.slice(0, oldSlashIdx) : '';
    const oldName =
      oldSlashIdx !== -1 ? oldFullRemotePath.slice(oldSlashIdx + 1) : oldFullRemotePath;

    const destDir = relDir ? `${this.remoteRoot}/${relDir}` : this.remoteRoot;
    if (relDir) {
      await this.client.ensureRemoteFolder(this.remoteRoot, relDir);
    }

    if (oldDir === destDir) {
      if (oldName !== newName) {
        await this.client.renameFile(oldFullRemotePath, newName);
      }
      return;
    }

    await this.client.moveFiles([oldFullRemotePath], destDir);
    if (oldName !== newName) {
      await this.client.renameFile(`${destDir}/${oldName}`, newName);
    }
  }

  async executeSync(
    diff: DiffResult,
    onCheckpoint?: (snapshot: SyncIndex) => Promise<void> | void,
    onProgress?: SyncProgressCallback
  ): Promise<SyncReport> {
    if (this.isRunning) {
      throw new Error('Sync is already in progress.');
    }
    this.isRunning = true;

    const updatedIndex: SyncIndex = { ...this.currentIndex };

    const report: SyncReport = {
      uploadedCount: 0,
      downloadedCount: 0,
      conflictCount: 0,
      renamedCount: 0,
      deletedRemoteCount: 0,
      deletedLocalCount: 0,
      errors: [],
      updatedIndex,
    };

    const checkpoint = async () => {
      if (onCheckpoint) {
        await onCheckpoint({ ...updatedIndex });
      }
    };

    try {
      // 1. Process Folder Renames first: one server-side move per folder, no per-file requests
      const folderRenames = diff.folderRenames || [];
      for (const item of folderRenames) {
        if (!item.oldPath) continue;
        try {
          const cleanOld = item.oldPath.replace(/^\/+|\/+$/g, '');
          const cleanNew = item.path.replace(/^\/+|\/+$/g, '');
          await this.renameRemote(`${this.remoteRoot}/${cleanOld}`, cleanNew);

          // Re-key baseline entries under the folder prefix without touching the NAS again
          const oldPrefix = `${cleanOld}/`;
          const newPrefix = `${cleanNew}/`;
          for (const key of Object.keys(updatedIndex)) {
            if (!key.startsWith(oldPrefix)) continue;
            const entry = updatedIndex[key];
            delete updatedIndex[key];
            updatedIndex[`${newPrefix}${key.slice(oldPrefix.length)}`] = entry;
          }
          report.renamedCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
        onProgress?.({ phase: 'rename', path: item.path });
      }
      if (folderRenames.length > 0) await checkpoint();

      // 2. Process File Renames (server-side move/rename, baseline re-keyed locally)
      const renames = diff.renames || [];
      for (const item of renames) {
        if (!item.remote || !item.oldPath) continue;
        try {
          await this.renameRemote(item.remote.fullRemotePath, item.path);

          const previous = updatedIndex[item.oldPath];
          delete updatedIndex[item.oldPath];
          updatedIndex[item.path] = previous
            ? { ...previous }
            : {
                localMtime: item.local?.mtime ?? Date.now(),
                remoteMtime: item.remote.mtime,
                size: item.local?.size ?? item.remote.size,
                md5: item.local?.md5 ?? item.remote.md5,
              };
          report.renamedCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
        onProgress?.({ phase: 'rename', path: item.path });
      }
      if (renames.length > 0) await checkpoint();

      // 3. Rename conflicts: mirror the untouched remote copy into a local conflict copy and
      //    upload it, so both the renamed local tree and the changed remote tree survive.
      const renameConflicts = diff.renameConflicts || [];
      if (renameConflicts.length > 0) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        for (const item of renameConflicts) {
          const files = item.remoteFiles || (item.remote ? [item.remote] : []);
          if (!item.oldPath || files.length === 0) continue;

          const isFolder = files.length > 1 || files.some((f) => f.path !== item.oldPath);
          const { dir: oldDir, name: oldName } = splitRelPath(item.oldPath);
          const conflictName = makeConflictName(oldName, timestamp);
          const conflictRoot = oldDir ? `${oldDir}/${conflictName}` : conflictName;

          for (const file of files) {
            // OOM guard: very large remote files stay remote-only, untouched
            if (file.size > LARGE_FILE_THRESHOLD_BYTES) continue;
            try {
              const localPath = isFolder
                ? `${conflictRoot}/${file.path.slice(item.oldPath.length + 1)}`
                : oldDir
                  ? `${oldDir}/${conflictName}`
                  : conflictName;
              const { dir: uploadDir, name: uploadName } = splitRelPath(localPath);
              const remoteFolder = uploadDir ? `${this.remoteRoot}/${uploadDir}` : this.remoteRoot;

              const content = await this.client.downloadFile(file.fullRemotePath);
              const writtenMtime = await this.vault.writeBinaryAtomic(localPath, content, file.mtime);
              await this.client.uploadFile(remoteFolder, uploadName, content, file.mtime);

              const remoteInfo =
                typeof this.client.getRemoteFileInfo === 'function'
                  ? await this.client.getRemoteFileInfo(`${remoteFolder}/${uploadName}`).catch(() => null)
                  : null;
              updatedIndex[localPath] = {
                localMtime:
                  typeof writtenMtime === 'number' && Number.isFinite(writtenMtime) && writtenMtime > 0
                    ? writtenMtime
                    : Date.now(),
                remoteMtime: remoteInfo?.mtime || file.mtime,
                size: content.byteLength,
                md5: remoteInfo?.md5 || file.md5,
              };
            } catch (e: unknown) {
              report.errors.push({ path: file.path, error: formatError(e) });
            }
          }

          // Keep the remote originals without resurrecting or deleting them on later syncs
          for (const file of files) {
            const previous = updatedIndex[file.path];
            updatedIndex[file.path] = {
              localMtime: previous?.localMtime ?? file.mtime,
              remoteMtime: file.mtime,
              size: file.size,
              md5: previous?.md5 ?? file.md5,
              preservedRemote: true,
            };
          }
          report.conflictCount++;
          onProgress?.({ phase: 'conflict', path: item.path });
        }
        await checkpoint();
      }

      // 4. Process Uploads (concurrency 3 for normal files, sequential 1 for >10MB files to reduce mobile memory pressure)
      const uploads = diff.uploads || [];
      const uploadOne = async (item: SyncActionItem) => {
        try {
          const content = await this.vault.readBinary(item.path);
          const slashIdx = item.path.lastIndexOf('/');
          const folder =
            slashIdx !== -1
              ? `${this.remoteRoot}/${item.path.substring(0, slashIdx)}`
              : this.remoteRoot;
          const fileName =
            slashIdx !== -1 ? item.path.substring(slashIdx + 1) : item.path;

          const explicitLocalMtime = item.local?.mtime;
          if (explicitLocalMtime !== undefined) {
            await this.client.uploadFile(folder, fileName, content, explicitLocalMtime);
          } else {
            await this.client.uploadFile(folder, fileName, content);
          }
          report.uploadedCount++;

          const localMtime = explicitLocalMtime || Date.now();
          const fullRemotePath = `${folder}/${fileName}`;
          const remoteInfo =
            typeof this.client.getRemoteFileInfo === 'function'
              ? await this.client.getRemoteFileInfo(fullRemotePath).catch(() => null)
              : null;

          updatedIndex[item.path] = {
            localMtime,
            remoteMtime: remoteInfo?.mtime || localMtime,
            size: content.byteLength,
            md5: remoteInfo?.md5 || item.local?.md5,
          };
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
        onProgress?.({ phase: 'upload', path: item.path });
      };

      const normalUploads = uploads.filter(
        (item) => (item.local?.size ?? 0) <= LARGE_FILE_THRESHOLD_BYTES
      );
      const largeUploads = uploads.filter(
        (item) => (item.local?.size ?? 0) > LARGE_FILE_THRESHOLD_BYTES
      );
      await runConcurrent(normalUploads, CONCURRENCY_LIMIT, uploadOne);
      await runConcurrent(largeUploads, 1, uploadOne);
      if (uploads.length > 0) await checkpoint();

      // 5. Process Downloads (concurrency 3 for normal files, sequential 1 for >10MB files)
      const downloads = diff.downloads || [];
      const downloadOne = async (item: SyncActionItem) => {
        if (!item.remote) return;
        try {
          const content = await this.client.downloadFile(item.remote.fullRemotePath);
          const writtenMtime = await this.vault.writeBinaryAtomic(
            item.path,
            content,
            item.remote.mtime
          );
          report.downloadedCount++;

          const actualLocalMtime =
            typeof writtenMtime === 'number' && Number.isFinite(writtenMtime) && writtenMtime > 0
              ? writtenMtime
              : Date.now();

          updatedIndex[item.path] = {
            localMtime: actualLocalMtime,
            remoteMtime: item.remote.mtime,
            size: content.byteLength,
            md5: item.remote.md5,
          };
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
        onProgress?.({ phase: 'download', path: item.path });
      };

      const normalDownloads = downloads.filter(
        (item) => (item.remote?.size ?? 0) <= LARGE_FILE_THRESHOLD_BYTES
      );
      const largeDownloads = downloads.filter(
        (item) => (item.remote?.size ?? 0) > LARGE_FILE_THRESHOLD_BYTES
      );
      await runConcurrent(normalDownloads, CONCURRENCY_LIMIT, downloadOne);
      await runConcurrent(largeDownloads, 1, downloadOne);
      if (downloads.length > 0) await checkpoint();

      // 6. Process Conflicts (short-circuit identical bytes; otherwise save backup copy, push both safely & update index)
      const conflicts = diff.conflicts || [];
      for (const item of conflicts) {
        if (!item.remote) continue;
        try {
          const remoteContent = await this.client.downloadFile(item.remote.fullRemotePath);
          const localContent = item.local ? await this.vault.readBinary(item.path) : null;

          const slashIdx = item.path.lastIndexOf('/');
          const folder =
            slashIdx !== -1
              ? `${this.remoteRoot}/${item.path.substring(0, slashIdx)}`
              : this.remoteRoot;
          const fileName =
            slashIdx !== -1 ? item.path.substring(slashIdx + 1) : item.path;

          // Zero-overhead byte short-circuit: skip creating redundant conflict copies when content matches
          if (localContent && item.local && buffersEqual(localContent, remoteContent)) {
            let remoteMtime = item.remote.mtime;
            let md5 = item.remote.md5 || item.local.md5;
            if (isLegacy1970Timestamp(item.remote.mtime, item.local.mtime)) {
              const localMtime = item.local.mtime || Date.now();
              await this.client.uploadFile(folder, fileName, localContent, localMtime);
              const remoteInfo =
                typeof this.client.getRemoteFileInfo === 'function'
                  ? await this.client.getRemoteFileInfo(`${folder}/${fileName}`).catch(() => null)
                  : null;
              remoteMtime = remoteInfo?.mtime || localMtime;
              md5 = remoteInfo?.md5 || md5;
            }
            updatedIndex[item.path] = {
              localMtime: item.local.mtime,
              remoteMtime,
              size: localContent.byteLength,
              md5,
            };
            continue;
          }

          const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const cleanBasePath = stripConflictSuffixes(item.path);
          const cleanSlashIdx = cleanBasePath.lastIndexOf('/');
          const cleanDir =
            cleanSlashIdx !== -1 ? cleanBasePath.substring(0, cleanSlashIdx + 1) : '';
          const cleanFileName =
            cleanSlashIdx !== -1 ? cleanBasePath.substring(cleanSlashIdx + 1) : cleanBasePath;

          const extIdx = cleanFileName.lastIndexOf('.');
          const baseName = extIdx > 0 ? cleanFileName.substring(0, extIdx) : cleanFileName;
          const ext = extIdx > 0 ? cleanFileName.substring(extIdx) : '';
          const conflictFileName = `${baseName} (conflict-syno-${timestamp})${ext}`;
          const conflictPath = `${cleanDir}${conflictFileName}`;

          const conflictWrittenMtime = await this.vault.writeBinaryAtomic(
            conflictPath,
            remoteContent,
            item.remote.mtime
          );
          const actualConflictLocalMtime =
            typeof conflictWrittenMtime === 'number' &&
            Number.isFinite(conflictWrittenMtime) &&
            conflictWrittenMtime > 0
              ? conflictWrittenMtime
              : Date.now();

          if (item.local && localContent) {
            try {
              const localMtime = item.local.mtime || Date.now();
              await this.client.uploadFile(folder, fileName, localContent, localMtime);

              const remoteInfo =
                typeof this.client.getRemoteFileInfo === 'function'
                  ? await this.client.getRemoteFileInfo(`${folder}/${fileName}`).catch(() => null)
                  : null;

              updatedIndex[item.path] = {
                localMtime,
                remoteMtime: remoteInfo?.mtime || localMtime,
                size: localContent.byteLength,
                md5: remoteInfo?.md5 || item.local.md5,
              };
            } catch (uploadErr: unknown) {
              throw new Error(
                `Conflict copy saved to ${conflictPath}, but uploading local version failed: ${formatError(uploadErr)}`
              );
            }
          }

          // Immediately push conflict snapshot to NAS & record index so multi-device edits stay visible
          // without risking false remote-deletion removal on the next sync
          try {
            await this.client.uploadFile(
              folder,
              conflictFileName,
              remoteContent,
              actualConflictLocalMtime
            );
            const conflictRemoteInfo =
              typeof this.client.getRemoteFileInfo === 'function'
                ? await this.client
                    .getRemoteFileInfo(`${folder}/${conflictFileName}`)
                    .catch(() => null)
                : null;

            updatedIndex[conflictPath] = {
              localMtime: actualConflictLocalMtime,
              remoteMtime: conflictRemoteInfo?.mtime || actualConflictLocalMtime,
              size: remoteContent.byteLength,
              md5: conflictRemoteInfo?.md5,
            };
          } catch (conflictUploadErr: unknown) {
            report.errors.push({
              path: conflictPath,
              error: formatError(conflictUploadErr),
            });
          }

          report.conflictCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
        onProgress?.({ phase: 'conflict', path: item.path });
      }
      if (conflicts.length > 0) await checkpoint();

      // 6b. Snapshot/remote mismatch: never delete the local note. Preserve it as a
      // (conflict-syno-...) copy and keep the cloud tree aligned with the actual NAS state.
      const snapshotConflicts = diff.snapshotConflicts || [];
      for (const item of snapshotConflicts) {
        if (!item.local) continue;
        try {
          const content = await this.vault.readBinary(item.path);
          const { dir, name } = splitRelPath(item.path);
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const conflictName = makeConflictName(name, timestamp);
          const conflictPath = dir ? `${dir}/${conflictName}` : conflictName;
          const writtenMtime = await this.vault.writeBinaryAtomic(
            conflictPath,
            content,
            item.local.mtime
          );
          const localMtime =
            typeof writtenMtime === 'number' &&
            Number.isFinite(writtenMtime) &&
            writtenMtime > 0
              ? writtenMtime
              : item.local.mtime || Date.now();

          try {
            const uploadMtime = item.local.mtime || Date.now();
            const folder = dir
              ? await this.client.ensureRemoteFolder(this.remoteRoot, dir)
              : this.remoteRoot;
            await this.client.uploadFile(folder, conflictName, content, uploadMtime);
            const conflictInfo =
              typeof this.client.getRemoteFileInfo === 'function'
                ? await this.client
                    .getRemoteFileInfo(`${folder}/${conflictName}`)
                    .catch(() => null)
                : null;
            updatedIndex[conflictPath] = {
              localMtime,
              remoteMtime: conflictInfo?.mtime || uploadMtime,
              size: content.byteLength,
              md5: conflictInfo?.md5 || item.local.md5,
            };
          } catch (uploadErr: unknown) {
            // Local conflict copy is safe on disk; next sync uploads it as a new file
            report.errors.push({ path: conflictPath, error: formatError(uploadErr) });
          }

          await this.vault.deleteFile(item.path);
          delete updatedIndex[item.path];
          report.conflictCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
        onProgress?.({ phase: 'conflict', path: item.path });
      }
      if (snapshotConflicts.length > 0) await checkpoint();

      // 7. Process Remote Deletions (keep a tombstone so remote copies cannot resurrect deleted notes)
      const deletesRemote = diff.deletesRemote || [];
      for (const item of deletesRemote) {
        try {
          const fullPath =
            item.remote?.fullRemotePath || `${this.remoteRoot}/${item.path}`;
          await this.client.deleteFile(fullPath);
          const previous = updatedIndex[item.path];
          updatedIndex[item.path] = {
            localMtime: previous?.localMtime ?? item.remote?.mtime ?? Date.now(),
            remoteMtime: previous?.remoteMtime ?? item.remote?.mtime ?? Date.now(),
            size: previous?.size ?? item.remote?.size ?? 0,
            md5: previous?.md5 ?? item.remote?.md5,
            deleted: true,
            deletedAt: Date.now(),
          };
          report.deletedRemoteCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
        onProgress?.({ phase: 'delete', path: item.path });
      }
      if (deletesRemote.length > 0) await checkpoint();

      // 8. Process Local Deletions
      const deletesLocal = diff.deletesLocal || [];
      for (const item of deletesLocal) {
        try {
          await this.vault.deleteFile(item.path);
          delete updatedIndex[item.path];
          report.deletedLocalCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
        onProgress?.({ phase: 'delete', path: item.path });
      }
      if (deletesLocal.length > 0) await checkpoint();

      // 9. Record/refresh Skips into baseline index so converged files stay up-to-date
      const skips = diff.skips || [];
      for (const item of skips) {
        if (item.local && item.remote) {
          updatedIndex[item.path] = {
            localMtime: item.local.mtime,
            remoteMtime: item.remote.mtime,
            size: item.local.size,
            md5: item.local.md5 || item.remote.md5,
          };
        }
      }

      // 10. Refresh the cloud tree snapshot so the next cycle skips the slow List API
      if (
        report.errors.length === 0 &&
        typeof this.client.ensureRemoteFolder === 'function' &&
        typeof this.client.uploadFile === 'function'
      ) {
        try {
          const snapshotFolder = await this.client.ensureRemoteFolder(
            this.remoteRoot,
            CLOUD_SNAPSHOT_FOLDER_NAME
          );
          const entries = snapshotEntriesFromIndex(updatedIndex);
          await this.client.uploadFile(
            snapshotFolder,
            CLOUD_SNAPSHOT_FILE_NAME,
            serializeCloudSnapshot(entries),
            Date.now()
          );
        } catch (snapshotErr: unknown) {
          console.warn('[SynologySync] Failed to refresh cloud snapshot:', snapshotErr);
        }
      }
    } finally {
      this.isRunning = false;
    }

    return report;
  }
}

export async function executeSyncCycle(
  client: SynologyApiClient,
  vault: VaultAdapter,
  remoteRoot: string,
  diff: DiffResult,
  currentIndex?: SyncIndex
): Promise<SyncReport> {
  const manager = new SyncManager(client, vault, remoteRoot, currentIndex);
  return await manager.executeSync(diff);
}
