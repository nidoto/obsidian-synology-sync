import {
  Plugin,
  Notice,
  requestUrl,
  RequestUrlParam,
  RequestUrlResponse,
  TFile,
  TFolder,
  normalizePath,
} from 'obsidian';
import {
  SynoSyncSettings,
  DEFAULT_SETTINGS,
  DEFAULT_DEVICE_NAME,
  CLOUD_SNAPSHOT_FOLDER_NAME,
  CLOUD_SNAPSHOT_FILE_NAME,
  LocalFileItem,
  PendingOperation,
  SyncIndex,
  RemoteFileItem,
  RecoveryMode,
  SyncActionItem,
  DiffResult,
} from './types';
import { RecoveryModal, SynologySyncSettingTab } from './settings/settings-tab';
import { QuickConnectResolver, ServRequestItem } from './syno/qc-resolver';
import {
  SynologyApiClient,
  HttpRequester,
  containsSkippedRemoteDir,
  isSessionExpiredError,
} from './syno/api-client';
import {
  computeDiff,
  isIgnored,
  isSuspiciousMassLocalDeletion,
  normalizeRemoteScope,
  RECOVERY_SYSTEM_IGNORE_PATTERNS,
  resolveSyncIndexForScope,
  shouldDropTombstone,
  shouldResetLegacyIndex,
} from './sync/diff-engine';
import {
  isConflictFilePath,
  LocalConflictCleanupPlan,
  partitionRemoteConflicts,
  planLocalConflictCleanup,
} from './sync/conflict-cleaner';
import {
  archiveRemoteConflicts,
  archiveRemoteTopLevelForRebuild,
  classifyPeerFilesOnRemoteRebuild,
  filterStaleRemoteConflicts,
  formatBackupTimestamp,
  generateRecoveryEpoch,
  readRecoveryMeta,
  reconcileBaselineFreeDiff,
  writeRecoveryMeta,
} from './sync/recovery-manager';
import { SyncManager, SyncProgress, VaultAdapter } from './sync/sync-manager';
import { SyncProgressModal } from './ui/sync-progress-modal';
import { DiffModal } from './ui/diff-modal';
import {
  entriesToRemoteFiles,
  isCloudSnapshotSuspicious,
  parseCloudSnapshot,
  serializeCloudSnapshot,
  snapshotEntriesFromIndex,
} from './sync/cloud-snapshot';
import { computeSimpleDiff, simpleDiffsEqual, SimpleDiffResult } from './sync/simple-diff';
import { msg } from './i18n';

const LOG_FILE_MAX_BYTES = 1024 * 1024;

/** Order-independent signature of a full diff, used by the fast-vs-full scan check. */
function diffActionSignature(diff: DiffResult): string {
  const parts: string[] = [];
  const push = (label: string, items?: SyncActionItem[]) => {
    for (const item of items ?? []) parts.push(`${label}:${item.path}`);
  };
  push('folder-rename', diff.folderRenames);
  push('rename', diff.renames);
  push('rename-conflict', diff.renameConflicts);
  push('upload', diff.uploads);
  push('download', diff.downloads);
  push('conflict', diff.conflicts);
  push('snapshot-conflict', diff.snapshotConflicts);
  push('delete-remote', diff.deletesRemote);
  push('delete-local', diff.deletesLocal);
  push('skip', diff.skips);
  return parts.sort().join('\n');
}

interface PersistedPluginData {
  settings?: Partial<SynoSyncSettings>;
  syncIndex?: SyncIndex;
  syncIndexScope?: string;
  lastSeenRecoveryEpoch?: string;
}

export default class SynologySyncPlugin extends Plugin {
  settings: SynoSyncSettings = this.cloneDefaultSettings();
  syncIndex: SyncIndex = {};
  private syncIndexScope: string = '';
  private lastSeenRecoveryEpoch: string = '';
  private statusBarEl!: HTMLElement;
  private lastStatusState: 'idle' | 'syncing' | 'error' | 'offline' | 'partial-error' = 'idle';
  private isSyncing: boolean = false;
  private syncIntervalId: number | null = null;
  private activeClient: SynologyApiClient | null = null;
  private hasPromptedConflictRecovery: boolean = false;
  private hasPromptedStaleClientWarning: boolean = false;
  private pendingOperations: PendingOperation[] = [];
  syncLogs: string[] = [];
  private progressModal: SyncProgressModal | null = null;
  private progressModalVisible = false;
  private progressNotice: Notice | null = null;
  private lastProgressUiAt = 0;
  private logWriteChain: Promise<void> = Promise.resolve();
  private logClosed = false;

  private cloneDefaultSettings(): SynoSyncSettings {
    return {
      ...DEFAULT_SETTINGS,
      ignorePatterns: [...DEFAULT_SETTINGS.ignorePatterns],
    };
  }

  async onload() {
    await this.loadSettings();

    // 1. Register Setting Tab
    this.addSettingTab(new SynologySyncSettingTab(this.app, this));

    // 2. Register Status Bar Item (clickable in error states to launch recovery)
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addEventListener('click', () => {
      if (this.lastStatusState === 'error' || this.lastStatusState === 'partial-error') {
        this.openRecoveryModal();
      }
    });
    this.setStatusBar('idle');

    // 3. Register Ribbon Icon
    this.addRibbonIcon('refresh-cw', 'Synology QuickSync', async () => {
      await this.runSync();
    });
    this.addRibbonIcon(
      'terminal',
      msg('View live sync progress', '查看实时同步进度'),
      () => {
        this.openProgressModal();
      }
    );

    // 4. Register Sync Command
    this.addCommand({
      id: 'sync-now',
      name: 'Sync now',
      callback: async () => {
        await this.runSync();
      },
    });

    this.addCommand({
      id: 'show-sync-progress',
      name: '查看实时同步进度',
      callback: () => {
        this.openProgressModal();
      },
    });

    // 5. Register Test Connection Command
    this.addCommand({
      id: 'test-connection',
      name: 'Test connection',
      callback: async () => {
        try {
          new Notice(msg('Testing connection to Synology NAS...', '正在测试群晖 NAS 连接...'));
          await this.testConnection();
          new Notice(msg('✓ Successfully connected to Synology NAS!', '✓ 群晖 NAS 连接成功！'));
        } catch (e: unknown) {
          const errMsg = e instanceof Error ? e.message : String(e);
          new Notice(msg(`✗ Connection failed: ${errMsg}`, `✗ 连接失败：${errMsg}`));
        }
      },
    });

    // 6. Register One-click Safe Recovery Command
    this.addCommand({
      id: 'repair-recover-sync',
      name: msg('Repair and recover sync', '一键安全恢复同步'),
      callback: () => {
        this.openRecoveryModal();
      },
    });

    // 7. Track local operations so the next sync can turn renames into server-side moves
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        this.recordPendingOperation({
          type: 'rename',
          path: file.path,
          oldPath,
          isDir: file instanceof TFolder,
          at: Date.now(),
        });
      })
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        this.recordPendingOperation({
          type: 'delete',
          path: file.path,
          isDir: file instanceof TFolder,
          at: Date.now(),
        });
      })
    );
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        this.recordPendingOperation({
          type: 'create',
          path: file.path,
          isDir: file instanceof TFolder,
          at: Date.now(),
        });
      })
    );

    // 8. Auto sync on startup using official onLayoutReady hook
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoSyncOnStartup) {
        this.runSync().catch(console.error);
      }
    });

    // 9. Setup periodic interval sync
    this.setupSyncInterval();
  }

  async onunload() {
    this.logClosed = true;
    this.hideProgressNotice();
    try {
      this.progressModal?.close();
    } catch (modalErr: unknown) {
      console.warn('[SynologySync] Failed to close progress modal:', modalErr);
    }
    this.progressModal = null;
    this.progressModalVisible = false;
    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    if (this.activeClient) {
      this.activeClient.logout().catch(console.error);
      this.activeClient = null;
    }
    this.setStatusBar('offline');
    try {
      await this.logWriteChain;
    } catch {
      // Best-effort flush; nothing else to do while unloading
    }
  }

  async loadSettings() {
    const rawData = (await this.loadData()) as (PersistedPluginData & Partial<SynoSyncSettings>) | null;
    if (rawData) {
      const rawSettings: Partial<SynoSyncSettings> =
        rawData.settings && typeof rawData.settings === 'object'
          ? rawData.settings
          : rawData;

      this.settings = {
        ...this.cloneDefaultSettings(),
        ...rawSettings,
        ignorePatterns: Array.isArray(rawSettings.ignorePatterns)
          ? [...rawSettings.ignorePatterns]
          : [...DEFAULT_SETTINGS.ignorePatterns],
      };
      this.lastSeenRecoveryEpoch =
        typeof rawData.lastSeenRecoveryEpoch === 'string' ? rawData.lastSeenRecoveryEpoch : '';

      if (shouldResetLegacyIndex(rawData.syncIndex, rawData.syncIndexScope)) {
        // Safely migrate pre-1.3.5 installs whose syncIndex lacked scope and may hold corrupted timestamps
        this.syncIndex = {};
        this.syncIndexScope = normalizeRemoteScope(this.settings.remotePath);
        await this.saveData({
          settings: this.settings,
          syncIndex: {},
          syncIndexScope: this.syncIndexScope,
          lastSeenRecoveryEpoch: this.lastSeenRecoveryEpoch,
        });
      } else {
        const resolved = resolveSyncIndexForScope(
          rawData.syncIndex,
          rawData.syncIndexScope,
          this.settings.remotePath
        );
        this.syncIndex = resolved.syncIndex;
        this.syncIndexScope = resolved.scope;
      }
    } else {
      this.settings = this.cloneDefaultSettings();
      this.syncIndex = {};
      this.syncIndexScope = normalizeRemoteScope(this.settings.remotePath);
      this.lastSeenRecoveryEpoch = '';
    }
  }

  async saveSettings() {
    const resolved = resolveSyncIndexForScope(
      this.syncIndex,
      this.syncIndexScope,
      this.settings.remotePath
    );
    this.syncIndex = resolved.syncIndex;
    this.syncIndexScope = resolved.scope;

    await this.saveData({
      settings: this.settings,
      syncIndex: this.syncIndex,
      syncIndexScope: resolved.scope,
      lastSeenRecoveryEpoch: this.lastSeenRecoveryEpoch,
    });
  }

  isSyncRunning(): boolean {
    return this.isSyncing;
  }

  private getEffectiveIgnorePatterns(): string[] {
    return [
      ...(this.settings.ignorePatterns || []),
      `${this.app.vault.configDir}/**`,
      ...RECOVERY_SYSTEM_IGNORE_PATTERNS,
    ];
  }

  /** Records a user-side vault operation; writes performed by sync itself are ignored. */
  private recordPendingOperation(op: PendingOperation): void {
    if (this.isSyncing) return;
    const ignore = this.getEffectiveIgnorePatterns();
    if (isIgnored(op.path, ignore) || (op.oldPath && isIgnored(op.oldPath, ignore))) return;
    this.pendingOperations.push(op);
    if (this.pendingOperations.length > 5000) {
      this.pendingOperations.splice(0, this.pendingOperations.length - 5000);
    }
  }

  /** Snapshots and clears operations captured before the current sync cycle. */
  private consumePendingOperations(): PendingOperation[] {
    const snapshot = this.pendingOperations;
    this.pendingOperations = [];
    return snapshot;
  }

  private getLogFilePath(): string {
    const pluginDir =
      this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return `${pluginDir}/syno-sync.log`;
  }

  private queueLogWrite(task: () => Promise<void>): Promise<void> {
    this.logWriteChain = this.logWriteChain.then(task).catch((e: unknown) => {
      console.error('[SynologySync] Log write failed:', e);
    });
    return this.logWriteChain;
  }

  private formatLogTimestamp(now: Date = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(
      now.getDate()
    )} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  }

  writeLog(message: string): void {
    if (this.logClosed) return;
    const timestamp = this.formatLogTimestamp();

    void this.queueLogWrite(async () => {
      const adapter = this.app.vault.adapter;
      const path = this.getLogFilePath();
      try {
        const stat = await adapter.stat(path);
        if (stat && stat.size >= LOG_FILE_MAX_BYTES) {
          await adapter.write(path, '');
        }
      } catch {
        // Log file does not exist yet
      }
      await adapter.append(path, `[${timestamp}] ${message}\n`);
    });
  }

  appendLog(message: string): void {
    if (this.logClosed) return;
    this.syncLogs.push(`[${this.formatLogTimestamp()}] ${message}`);
    if (this.syncLogs.length > 5000) {
      this.syncLogs.splice(0, this.syncLogs.length - 5000);
    }
    this.writeLog(message);
    // UI updates are best-effort only: logging must never break sync or snapshot generation
    if (this.progressModal && this.progressModalVisible) {
      try {
        this.progressModal.updateLog(this.syncLogs.join('\n'));
      } catch (uiErr: unknown) {
        console.warn('[SynologySync] Progress modal update failed:', uiErr);
      }
    }
  }

  private async startOperationLog(header: string): Promise<void> {
    if (this.logClosed) return;
    this.syncLogs = [];
    const path = this.getLogFilePath();
    await this.queueLogWrite(() => this.app.vault.adapter.write(path, ''));
    this.appendLog(header);
  }

  private openProgressModal(): void {
    if (this.progressModalVisible) return;
    this.progressModal = new SyncProgressModal(this.app, this.syncLogs, () => {
      this.progressModalVisible = false;
      this.progressModal = null;
    });
    this.progressModal.open();
    this.progressModalVisible = true;
  }

  async readSyncLog(): Promise<string> {
    try {
      return await this.app.vault.adapter.read(this.getLogFilePath());
    } catch {
      return '';
    }
  }

  /** Writes a local tree snapshot (seconds mtime) into <vault>/_synology-sync/.syno-tree-snapshot.json */
  async generateLocalSnapshot(): Promise<number> {
    const ignore = this.getEffectiveIgnorePatterns();
    const snapshotFolder = CLOUD_SNAPSHOT_FOLDER_NAME;
    const snapshotPath = `${snapshotFolder}/${CLOUD_SNAPSHOT_FILE_NAME}`;

    if (!this.app.vault.getAbstractFileByPath(snapshotFolder)) {
      await this.app.vault.createFolder(snapshotFolder);
    }

    const entries = this.app.vault
      .getFiles()
      .filter(
        (file) =>
          !isIgnored(file.path, ignore) && !file.path.startsWith(`${snapshotFolder}/`)
      )
      .map((file) => ({
        path: file.path.replace(/\\/g, '/'),
        size: file.stat.size,
        mtime: Math.floor(file.stat.mtime / 1000),
        isdir: false,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));

    await this.app.vault.adapter.write(snapshotPath, JSON.stringify(entries));
    this.appendLog(`已生成本地快照: ${entries.length} 个文件 -> ${snapshotPath}`);
    return entries.length;
  }

  /** Uploads the locally generated snapshot to <remote>/_synology-sync/.syno-tree-snapshot.json */
  async uploadSnapshotToCloud(): Promise<void> {
    const remoteRoot = this.settings.remotePath.trim().replace(/\/+$/, '');
    const snapshotPath = `${CLOUD_SNAPSHOT_FOLDER_NAME}/${CLOUD_SNAPSHOT_FILE_NAME}`;
    this.appendLog(`上传快照: 开始, 远端根目录 "${remoteRoot}"`);

    const exists = await this.app.vault.adapter.exists(snapshotPath);
    if (!exists) {
      this.appendLog(`上传快照失败: 本地缺少 ${snapshotPath}`);
      throw new Error(
        msg(
          'Local snapshot not found. Generate it first.',
          '本地未找到快照文件，请先点击“生成本地快照”。'
        )
      );
    }
    if (!remoteRoot) {
      this.appendLog('上传快照失败: 远端目录路径为空');
      throw new Error(
        msg(
          'Remote vault path is empty. Set it in Connection settings first.',
          '群晖远端目录路径为空，请先在连接设置中填写目标目录。'
        )
      );
    }

    const text = await this.app.vault.adapter.read(snapshotPath);
    this.appendLog(`上传快照: 已读取本地文件, ${text.length} 字符`);

    this.appendLog('上传快照: 正在登录群晖获取客户端...');
    const client = await this.getAuthenticatedClient();
    this.appendLog('上传快照: 客户端已就绪 (sid 有效)');

    this.appendLog(`上传快照: 正在确保远端目录 ${remoteRoot}/${CLOUD_SNAPSHOT_FOLDER_NAME} ...`);
    const folder = await client.ensureRemoteFolder(remoteRoot, CLOUD_SNAPSHOT_FOLDER_NAME);
    this.appendLog(`上传快照: 远端目录已就绪 ${folder}`);

    const buffer = new TextEncoder().encode(text).buffer as ArrayBuffer;
    this.appendLog(`上传快照: 正在上传 ${folder}/${CLOUD_SNAPSHOT_FILE_NAME} (${buffer.byteLength} 字节)...`);
    await client.uploadFile(folder, CLOUD_SNAPSHOT_FILE_NAME, buffer, Date.now());
    this.appendLog('上传快照: 上传接口已返回, 正在校验云端文件...');

    const remoteInfo = await client.getRemoteFileInfo(
      `${folder}/${CLOUD_SNAPSHOT_FILE_NAME}`
    );
    if (!remoteInfo) {
      const folderInfo = await client.getRemoteFileInfo(folder).catch(() => null);
      this.appendLog(
        `上传快照失败: 上传后校验未找到云端文件 (目录${folderInfo ? '存在' : '也不存在'})`
      );
      throw new Error(
        msg(
          `Upload verification failed: ${folder}/${CLOUD_SNAPSHOT_FILE_NAME} not found on NAS.`,
          `上传校验失败：群晖上未找到 ${folder}/${CLOUD_SNAPSHOT_FILE_NAME}，请检查远端目录与账号权限。`
        )
      );
    }

    this.appendLog(
      `云端快照已更新并校验通过: ${folder}/${CLOUD_SNAPSHOT_FILE_NAME} (${remoteInfo.size} 字节)`
    );
  }

  openDiffModal(): void {
    if (this.isSyncing) {
      new Notice(
        msg(
          'Sync or recovery is currently running. Please wait until it finishes.',
          '当前正在同步或恢复中，请等待本次操作结束后再试。'
        )
      );
      return;
    }
    new DiffModal(this.app, this).open();
  }

  /** Local files as recorded by the sync index (fast path; may be stale). */
  private getIndexLocalFiles(): LocalFileItem[] {
    const effectiveIgnore = this.getEffectiveIgnorePatterns();
    const snapshotPrefix = `${CLOUD_SNAPSHOT_FOLDER_NAME}/`;
    const files: LocalFileItem[] = [];
    for (const [path, entry] of Object.entries(this.syncIndex)) {
      if (!entry || entry.deleted || entry.preservedRemote) continue;
      if (!path || isIgnored(path, effectiveIgnore) || path.startsWith(snapshotPrefix)) {
        continue;
      }
      files.push({ path, mtime: entry.localMtime, size: entry.size });
    }
    return files;
  }

  async buildDiffPreview(): Promise<{
    plan: SimpleDiffResult;
    remoteSource: 'snapshot' | 'list';
    indexMismatch: boolean;
  }> {
    const effectiveIgnore = this.getEffectiveIgnorePatterns();
    const snapshotPrefix = `${CLOUD_SNAPSHOT_FOLDER_NAME}/`;
    const localFiles = this.getLocalFiles().filter(
      (file) =>
        !isIgnored(file.path, effectiveIgnore) && !file.path.startsWith(snapshotPrefix)
    );
    const { remoteFiles, remoteSource } =
      await this.fetchRemoteFilesWithSessionFallback(effectiveIgnore);

    // Fast check trusts the sync index; the full scan reads real mtime/size from disk.
    const indexLocalFiles = this.getIndexLocalFiles();
    const fastPlan = computeSimpleDiff(indexLocalFiles, remoteFiles);
    const plan = computeSimpleDiff(localFiles, remoteFiles);
    const indexMismatch =
      indexLocalFiles.length > 0 && !simpleDiffsEqual(fastPlan, plan);
    if (indexMismatch) {
      this.appendLog('检测到本地文件变更未记录，已强制重新扫描。');
    }

    this.appendLog(
      `差异对比完成 (${
        remoteSource === 'snapshot' ? '云端快照' : '全量扫描'
      }): 本地独有 ${plan.localOnly.length}, 云端独有 ${plan.remoteOnly.length}, 内容不同 ${plan.different.length}`
    );
    return { plan, remoteSource, indexMismatch };
  }

  private splitRelativePath(path: string): { dir: string; name: string } {
    const idx = path.lastIndexOf('/');
    return idx === -1
      ? { dir: '', name: path }
      : { dir: path.slice(0, idx), name: path.slice(idx + 1) };
  }

  async runForceOverride(mode: 'local' | 'remote'): Promise<void> {
    if (this.isSyncing) {
      new Notice(msg('Sync is already in progress.', '同步正在进行中，请稍候。'));
      return;
    }
    if (!this.validateSettingsConfigured()) return;

    this.ensureScopeAligned();
    this.consumePendingOperations();

    const modeLabel =
      mode === 'local'
        ? msg('Overriding remote with local', '以本地为准覆盖云端')
        : msg('Overriding local with remote', '以云端为准覆盖本地');

    this.isSyncing = true;
    this.setStatusBar('syncing', `${modeLabel}...`);
    await this.startOperationLog(`=== ${modeLabel} ===`);
    this.appendLog(`目标目录: ${this.settings.remotePath}`);

    const effectiveIgnore = this.getEffectiveIgnorePatterns();
    const vaultAdapter = this.getVaultAdapter();
    const remoteRoot = this.settings.remotePath.replace(/\/+$/, '');
    const snapshotPrefix = `${CLOUD_SNAPSHOT_FOLDER_NAME}/`;
    const errors: Array<{ path: string; error: string }> = [];
    const recordError = (path: string, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ path, error: message });
      this.appendLog(`错误: ${path}: ${message}`);
    };

    let uploaded = 0;
    let downloaded = 0;
    let deletedRemote = 0;
    let trashedLocal = 0;

    try {
      new Notice(`${modeLabel}：正在获取双端文件列表...`);
      const { client, remoteFiles } =
        await this.fetchRemoteFilesWithSessionFallback(effectiveIgnore);
      const remoteItems = remoteFiles.filter((file) => !file.isdir);
      const localFiles = this.getLocalFiles().filter(
        (file) =>
          !isIgnored(file.path, effectiveIgnore) && !file.path.startsWith(snapshotPrefix)
      );
      const plan = computeSimpleDiff(localFiles, remoteItems);
      const total =
        mode === 'local'
          ? plan.remoteOnly.length + plan.localOnly.length + plan.different.length
          : plan.localOnly.length + plan.remoteOnly.length + plan.different.length;
      let done = 0;
      const step = (label: string, path: string) => {
        done++;
        this.appendLog(`${label} (${done}/${total}): ${path}`);
        this.setStatusBar('syncing', `${label} (${done}/${total})`);
        this.updateProgressNotice(`${label} (${done}/${total}): ${path}`);
      };
      this.appendLog(
        `差异: 本地独有 ${plan.localOnly.length}, 云端独有 ${plan.remoteOnly.length}, 内容不同 ${plan.different.length}`
      );

      if (mode === 'local') {
        const updatedIndex: SyncIndex = { ...this.syncIndex };

        for (const item of plan.remoteOnly) {
          try {
            await client.deleteFile(
              item.remote?.fullRemotePath ?? `${remoteRoot}/${item.path}`
            );
            delete updatedIndex[item.path];
            deletedRemote++;
          } catch (err: unknown) {
            recordError(item.path, err);
          }
          step(msg('Deleting remote', '正在删除云端'), item.path);
        }

        for (const item of [...plan.localOnly, ...plan.different]) {
          try {
            const content = await vaultAdapter.readBinary(item.path);
            const { dir, name } = this.splitRelativePath(item.path);
            const folder = dir
              ? await client.ensureRemoteFolder(remoteRoot, dir)
              : remoteRoot;
            const localMtime = item.local?.mtime ?? Date.now();
            await client.uploadFile(folder, name, content, localMtime);
            uploaded++;

            let remoteMtime = localMtime;
            let md5 = item.local?.md5;
            const info = await client
              .getRemoteFileInfo(`${folder}/${name}`)
              .catch(() => null);
            if (info) {
              remoteMtime = info.mtime;
              md5 = info.md5;
            }
            updatedIndex[item.path] = {
              localMtime,
              remoteMtime,
              size: content.byteLength,
              md5,
            };
          } catch (err: unknown) {
            recordError(item.path, err);
          }
          step(msg('Uploading', '正在上传'), item.path);
        }

        this.syncIndex = updatedIndex;
        await this.saveSettings();
        this.appendLog('同步基准索引已更新，正在刷新云端快照...');
        try {
          const snapshotFolder = await client.ensureRemoteFolder(
            remoteRoot,
            CLOUD_SNAPSHOT_FOLDER_NAME
          );
          const entries = snapshotEntriesFromIndex(updatedIndex);
          await client.uploadFile(
            snapshotFolder,
            CLOUD_SNAPSHOT_FILE_NAME,
            serializeCloudSnapshot(entries),
            Date.now()
          );
          this.appendLog(`云端快照已更新: ${entries.length} 项`);
        } catch (snapshotErr: unknown) {
          recordError(
            `${CLOUD_SNAPSHOT_FOLDER_NAME}/${CLOUD_SNAPSHOT_FILE_NAME}`,
            snapshotErr
          );
        }
      } else {
        for (const item of plan.localOnly) {
          try {
            await vaultAdapter.deleteFile(item.path);
            trashedLocal++;
          } catch (err: unknown) {
            recordError(item.path, err);
          }
          step(msg('Trashing local', '正在移入回收站'), item.path);
        }

        const failedDownloads = new Set<string>();
        for (const item of [...plan.remoteOnly, ...plan.different]) {
          if (!item.remote) continue;
          try {
            const content = await client.downloadFile(item.remote.fullRemotePath);
            await vaultAdapter.writeBinaryAtomic(item.path, content, item.remote.mtime);
            downloaded++;
          } catch (err: unknown) {
            failedDownloads.add(item.path);
            recordError(item.path, err);
          }
          step(msg('Downloading', '正在下载'), item.path);
        }

        const localAfter = new Map(
          this.getLocalFiles().map((file) => [file.path, file])
        );
        const rebuilt: SyncIndex = {};
        for (const remote of remoteItems) {
          if (failedDownloads.has(remote.path)) continue;
          const local = localAfter.get(remote.path);
          rebuilt[remote.path] = {
            localMtime: local?.mtime ?? remote.mtime,
            remoteMtime: remote.mtime,
            size: remote.size,
            md5: remote.md5,
          };
        }
        this.syncIndex = rebuilt;
        await this.saveSettings();
        this.appendLog(
          `已按云端文件列表重建同步基准索引: ${Object.keys(rebuilt).length} 项`
        );
      }

      const summary =
        mode === 'local'
          ? msg(
              `Remote override complete: deleted ${deletedRemote} remote file(s), uploaded ${uploaded}, failed ${errors.length}.`,
              `以本地为准完成：删除云端 ${deletedRemote} 个，上传 ${uploaded} 个，失败 ${errors.length} 个。`
            )
          : msg(
              `Local override complete: moved ${trashedLocal} local file(s) to trash, downloaded ${downloaded}, failed ${errors.length}.`,
              `以云端为准完成：本地移入回收站 ${trashedLocal} 个，下载 ${downloaded} 个，失败 ${errors.length} 个。`
            );
      this.appendLog(summary);
      this.hideProgressNotice();
      if (errors.length > 0) {
        this.setStatusBar('partial-error');
        new Notice(`${summary} ${errors[0].path}: ${errors[0].error}`, 12000);
      } else {
        this.setStatusBar('idle', 'Synced');
        new Notice(summary, 10000);
      }
    } catch (e: unknown) {
      this.hideProgressNotice();
      this.setStatusBar('error');
      const errMsg = e instanceof Error ? e.message : String(e);
      this.appendLog(`${modeLabel}失败: ${errMsg}`);
      if (e instanceof Error && e.stack) {
        this.appendLog(`错误堆栈:\n${e.stack}`);
      }
      new Notice(`${modeLabel}失败：${errMsg}`, 12000);
      console.error('[SynologySync] Force override failed:', e);
      this.activeClient = null;
    } finally {
      this.hideProgressNotice();
      this.isSyncing = false;
    }
  }

  private updateProgressNotice(message: string, force = false): void {
    if (!this.settings.showDetailedProgress) return;
    const now = Date.now();
    if (!force && now - this.lastProgressUiAt < 120) return;
    this.lastProgressUiAt = now;
    if (this.progressNotice) {
      this.progressNotice.setMessage(message);
    } else {
      this.progressNotice = new Notice(message, 0);
    }
  }

  private hideProgressNotice(): void {
    this.progressNotice?.hide();
    this.progressNotice = null;
  }

  countLocalConflictFiles(): number {
    const ignore = this.getEffectiveIgnorePatterns();
    return this.getLocalFiles().filter(
      (f) => !isIgnored(f.path, ignore) && isConflictFilePath(f.path)
    ).length;
  }

  openRecoveryModal(): void {
    if (this.isSyncing) {
      new Notice(
        msg(
          'Sync or recovery is currently running. Please wait until it finishes.',
          '当前正在同步或恢复中，请等待本次操作结束后再试。'
        )
      );
      return;
    }
    new RecoveryModal(this.app, this).open();
  }

  showRecoveryNotice(message: string, duration = 12000): void {
    const fragment = createFragment();
    fragment.createSpan({ text: `${message} ` });
    const btn = fragment.createEl('button', {
      text: msg('Safe recovery', '一键安全恢复'),
      cls: 'mod-cta',
    });
    const notice = new Notice(fragment, duration);
    btn.addEventListener('click', () => {
      notice.hide();
      this.openRecoveryModal();
    });
  }

  resetActiveSession() {
    if (this.activeClient) {
      this.activeClient.logout().catch(console.error);
      this.activeClient = null;
    }
  }

  setupSyncInterval() {
    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    if (this.settings.syncIntervalMinutes > 0) {
      this.syncIntervalId = this.registerInterval(
        window.setInterval(() => {
          this.runSync().catch(console.error);
        }, this.settings.syncIntervalMinutes * 60 * 1000)
      );
    }
  }

  private setStatusBar(
    state: 'idle' | 'syncing' | 'error' | 'offline' | 'partial-error',
    text?: string
  ) {
    if (!this.statusBarEl) return;
    this.lastStatusState = state;
    const clickable = state === 'error' || state === 'partial-error';
    this.statusBarEl.setCssStyles({ cursor: clickable ? 'pointer' : '' });
    this.statusBarEl.setAttribute(
      'aria-label',
      clickable ? msg('Click to open One-click Safe Recovery', '点击打开一键安全恢复') : ''
    );

    if (state === 'idle') {
      this.statusBarEl.setText(text ? `✓ Syno: ${text}` : '✓ Syno: Idle');
    } else if (state === 'syncing') {
      this.statusBarEl.setText(text ? `⏳ Syno: ${text}` : '⏳ Syno: Syncing...');
    } else if (state === 'error') {
      this.statusBarEl.setText('✗ Syno: Error');
    } else if (state === 'partial-error') {
      this.statusBarEl.setText('! Syno: Partial Error');
    } else {
      this.statusBarEl.setText('');
    }
  }


  private parseJsonResponse(res: { text?: string; json?: unknown }): unknown {
    if (typeof res.text === 'string' && res.text.trim()) {
      try {
        return JSON.parse(res.text.trim()) as unknown;
      } catch {
        // Response is binary or plain text (e.g. Markdown note), not JSON
        return undefined;
      }
    }
    try {
      return res.json;
    } catch {
      return undefined;
    }
  }

  private createResolver(): QuickConnectResolver {
    const pingFn = async (url: string, timeoutMs: number = 2000): Promise<boolean> => {
      let timeoutHandle: number | null = null;
      const timeoutPromise = new Promise<boolean>((resolve) => {
        timeoutHandle = window.setTimeout(() => resolve(false), timeoutMs);
      });

      const pingPromise = (async () => {
        try {
          const res = await requestUrl({
            url: `${url}/webapi/entry.cgi?api=SYNO.API.Info&version=1&method=query&query=SYNO.API.Auth`,
            method: 'GET',
            throw: false,
          });
          const data = this.parseJsonResponse(res) as { success?: boolean } | undefined;
          if (data && data.success === true) return true;

          if (res.status === 200 || res.status === 404 || res.status === 302) {
            const fallback = await requestUrl({
              url: `${url}/webapi/auth.cgi?api=SYNO.API.Auth&version=1&method=query`,
              method: 'GET',
              throw: false,
            });
            const fbData = this.parseJsonResponse(fallback) as { success?: boolean } | undefined;
            return Boolean(fbData && fbData.success === true);
          }
          return false;
        } catch {
          return false;
        } finally {
          if (timeoutHandle !== null) {
            window.clearTimeout(timeoutHandle);
          }
        }
      })();
      return Promise.race([pingPromise, timeoutPromise]);
    };

    const qcFetcher = async (url: string, body: ServRequestItem[]): Promise<unknown> => {
      let timer: number | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          reject(new Error('网络请求超时，请检查群晖连接或局域网地址'));
        }, 20000);
      });
      try {
        const res = (await Promise.race([
          requestUrl({
            url,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            throw: false,
          }),
          timeout,
        ])) as RequestUrlResponse;
        return this.parseJsonResponse(res);
      } catch (err: unknown) {
        console.warn('[SynologySync] QuickConnect 请求失败:', err);
        return null;
      } finally {
        if (timer !== undefined) window.clearTimeout(timer);
      }
    };

    return new QuickConnectResolver(pingFn, qcFetcher);
  }

  private getHttpRequester(): HttpRequester {
    const REQUEST_TIMEOUT_MS = 20_000;
    return async (options) => {
      const param: RequestUrlParam = {
        url: options.url,
        method: options.method || 'GET',
        headers: options.headers,
        body: options.body,
        throw: false,
      };
      let timer: number | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          reject(new Error('网络请求超时，请检查群晖连接或局域网地址'));
        }, REQUEST_TIMEOUT_MS);
      });
      let res: RequestUrlResponse;
      try {
        res = await Promise.race([requestUrl(param), timeout]);
      } finally {
        if (timer !== undefined) window.clearTimeout(timer);
      }
      const parsedJson = this.parseJsonResponse(res);
      return {
        status: res.status,
        headers: res.headers,
        json: parsedJson,
        text: res.text,
        arrayBuffer: res.arrayBuffer,
      };
    };
  }

  private getVaultAdapter(): VaultAdapter {
    return {
      readBinary: async (path: string) => {
        const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
        if (file instanceof TFile) {
          return await this.app.vault.readBinary(file);
        }
        throw new Error(`File not found: ${path}`);
      },
      writeBinaryAtomic: async (
        path: string,
        content: ArrayBuffer,
        mtime?: number
      ): Promise<number> => {
        const norm = normalizePath(path);
        const slashIdx = norm.lastIndexOf('/');
        if (slashIdx !== -1) {
          const parentDir = norm.substring(0, slashIdx);
          const parts = parentDir.split('/');
          let current = '';
          for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (!this.app.vault.getAbstractFileByPath(current)) {
              try {
                await this.app.vault.createFolder(current);
              } catch {
                // Ignore if already created concurrently
              }
            }
          }
        }

        const writeOpts =
          typeof mtime === 'number' && Number.isFinite(mtime) && mtime > 0
            ? { mtime }
            : undefined;
        const existing = this.app.vault.getAbstractFileByPath(norm);
        let targetFile: TFile;
        if (existing instanceof TFile) {
          await this.app.vault.modifyBinary(existing, content, writeOpts);
          targetFile = existing;
        } else {
          targetFile = await this.app.vault.createBinary(norm, content, writeOpts);
        }

        // Read back the actual mtime written to disk (guards against OS/mobile FS ignoring DataWriteOptions.mtime)
        const stat = await this.app.vault.adapter.stat(norm);
        return stat?.mtime ?? targetFile.stat.mtime ?? Date.now();
      },
      deleteFile: async (path: string) => {
        const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
        if (file instanceof TFile) {
          // Move to trash, honoring Obsidian user deletion preferences
          await this.app.fileManager.trashFile(file);
        }
      },
    };
  }

  private getLocalFiles(): LocalFileItem[] {
    const files = this.app.vault.getFiles();
    return files.map((f) => ({
      path: f.path,
      mtime: f.stat.mtime,
      size: f.stat.size,
    }));
  }

  private async getAuthenticatedClient(): Promise<SynologyApiClient> {
    if (this.activeClient && this.activeClient.getSid()) {
      return this.activeClient;
    }

    const http = this.getHttpRequester();
    const resolver = this.createResolver();

    const baseUrl = await resolver.resolveBaseUrl(
      this.settings.quickConnectId,
      this.settings.lanAddress
    );
    const client = new SynologyApiClient(baseUrl, http);
    client.setOnSessionExpired(async () => {
      const result = await client.login(
        this.settings.account,
        this.settings.password,
        this.settings.otpCode,
        this.settings.deviceId,
        this.settings.deviceName
      );
      await this.persistDeviceTrust(result.did);
      return result.sid;
    });
    const result = await client.login(
      this.settings.account,
      this.settings.password,
      this.settings.otpCode,
      this.settings.deviceId,
      this.settings.deviceName
    );
    await this.persistDeviceTrust(result.did);

    this.activeClient = client;
    return client;
  }

  private async persistDeviceTrust(did?: string): Promise<void> {
    let changed = false;
    if (did && did !== this.settings.deviceId) {
      this.settings.deviceId = did;
      changed = true;
    }
    if (!this.settings.deviceName) {
      this.settings.deviceName = DEFAULT_DEVICE_NAME;
      changed = true;
    }
    if (changed) {
      await this.saveSettings();
    }
  }

  async testConnection(): Promise<void> {
    if (!this.settings.quickConnectId && !this.settings.lanAddress) {
      throw new Error(
        msg(
          'Please configure a QuickConnect ID or LAN address in settings.',
          '请先在插件设置中填写 QuickConnect ID 或局域网地址。'
        )
      );
    }
    if (!this.settings.account || !this.settings.password) {
      throw new Error(
        msg(
          'Please configure your Synology DSM account and password in settings.',
          '请先在插件设置中填写群晖 DSM 账号和密码。'
        )
      );
    }

    const http = this.getHttpRequester();
    const resolver = this.createResolver();

    const baseUrl = await resolver.resolveBaseUrl(
      this.settings.quickConnectId,
      this.settings.lanAddress
    );
    const client = new SynologyApiClient(baseUrl, http);
    const result = await client.login(
      this.settings.account,
      this.settings.password,
      this.settings.otpCode,
      this.settings.deviceId,
      this.settings.deviceName
    );
    await this.persistDeviceTrust(result.did);
    try {
      // Login successful
    } finally {
      await client.logout().catch(console.error);
    }
  }

  private validateSettingsConfigured(): boolean {
    if (!this.settings.quickConnectId && !this.settings.lanAddress) {
      new Notice(
        msg(
          'Please configure a QuickConnect ID or LAN address in settings.',
          '请先在设置中填写 QuickConnect ID 或局域网地址。'
        )
      );
      return false;
    }
    if (!this.settings.account || !this.settings.password) {
      new Notice(
        msg(
          'Please configure your Synology DSM account and password in settings.',
          '请先在设置中填写群晖 DSM 账号和密码。'
        )
      );
      return false;
    }
    if (!this.settings.remotePath) {
      new Notice(
        msg(
          'Please configure the remote folder path on your Synology NAS.',
          '请先在设置中配置群晖远端目录路径。'
        )
      );
      return false;
    }
    return true;
  }

  private ensureScopeAligned(): void {
    const scopeCheck = resolveSyncIndexForScope(
      this.syncIndex,
      this.syncIndexScope,
      this.settings.remotePath
    );
    if (scopeCheck.reset) {
      this.syncIndex = scopeCheck.syncIndex;
      this.syncIndexScope = scopeCheck.scope;
      new Notice(
        msg(
          'Remote path changed; sync baseline index reset safely.',
          '检测到远端目录变更，已安全重置同步基准索引。'
        )
      );
    } else if (!this.syncIndexScope) {
      this.syncIndexScope = scopeCheck.scope;
    }
  }

  private async fetchRemoteFilesWithSessionFallback(
    effectiveIgnore: string[]
  ): Promise<{
    client: SynologyApiClient;
    remoteFiles: RemoteFileItem[];
    remoteSource: 'snapshot' | 'list';
  }> {
    let client = await this.getAuthenticatedClient();
    const shouldIgnoreRemote = (relPath: string, isdir: boolean) =>
      isIgnored(isdir ? `${relPath}/` : relPath, effectiveIgnore);
    const remoteRoot = this.settings.remotePath.replace(/\/+$/, '');

    const fetchFromSnapshot = async (): Promise<RemoteFileItem[] | null> => {
      this.appendLog('正在尝试下载云端快照...');
      console.log('[SynologySync] 开始下载云端快照:', this.settings.remotePath);
      let text: string | null = null;
      try {
        text = await client.downloadCloudSnapshot(this.settings.remotePath);
      } catch (snapshotDownloadErr: unknown) {
        console.error('[SynologySync] 快照下载异常:', snapshotDownloadErr);
        text = null;
      }
      if (text === null) {
        this.appendLog('快照下载失败或超时，准备降级全量扫描...');
        console.warn('[SynologySync] 快照下载失败或超时，降级全量 List 扫描');
        return null;
      }
      this.appendLog(`云端快照下载成功 (${text.length} 字符)，正在解析...`);
      console.log('[SynologySync] 云端快照下载成功，字符数:', text.length);

      const entries = parseCloudSnapshot(text);
      if (!entries) {
        this.appendLog('云端快照解析失败，回退全量 List API 扫描');
        return null;
      }

      const snapshotFolderPrefix = `${CLOUD_SNAPSHOT_FOLDER_NAME}/`;
      const remoteFiles = entriesToRemoteFiles(entries, remoteRoot).filter(
        (file) =>
          file.path !== CLOUD_SNAPSHOT_FOLDER_NAME &&
          !file.path.startsWith(snapshotFolderPrefix) &&
          file.path !== CLOUD_SNAPSHOT_FILE_NAME &&
          !containsSkippedRemoteDir(file.path) &&
          !shouldIgnoreRemote(file.path, file.isdir)
      );

      const remoteFileCount = remoteFiles.filter((f) => !f.isdir).length;
      const localFileCount = this.getLocalFiles().filter(
        (f) => !isIgnored(f.path, effectiveIgnore)
      ).length;
      const baselineActiveCount = Object.values(this.syncIndex).filter(
        (entry) => entry && !entry.deleted
      ).length;
      const expectedCount = Math.max(localFileCount, baselineActiveCount);

      if (isCloudSnapshotSuspicious(remoteFileCount, expectedCount)) {
        this.appendLog(
          `云端快照与本地差异异常（快照 ${remoteFileCount} 个文件 / 预期 ${expectedCount}），回退全量 List 校验`
        );
        return null;
      }

      // A snapshot left behind by a failed refresh may omit our own recent uploads.
      // Verify baseline files missing from it before diffing, so they are never deleted locally.
      const snapshotPaths = new Set(remoteFiles.filter((f) => !f.isdir).map((f) => f.path));
      const missingBaselinePaths = Object.keys(this.syncIndex).filter(
        (path) =>
          this.syncIndex[path] &&
          !this.syncIndex[path].deleted &&
          !snapshotPaths.has(path) &&
          !isIgnored(path, effectiveIgnore)
      );

      if (missingBaselinePaths.length > 50) {
        this.appendLog(
          `快照缺失 ${missingBaselinePaths.length} 个已知文件，回退全量 List 校验`
        );
        return null;
      }

      for (const path of missingBaselinePaths) {
        const info = await client
          .getRemoteFileInfo(`${remoteRoot}/${path}`)
          .catch(() => null);
        if (info) {
          remoteFiles.push({
            path,
            fullRemotePath: `${remoteRoot}/${path}`,
            isdir: false,
            mtime: info.mtime,
            size: info.size,
            md5: info.md5,
          });
        }
      }
      if (missingBaselinePaths.length > 0) {
        this.appendLog(
          `快照缺失核验: 检查 ${missingBaselinePaths.length} 个基线文件，已补回仍存在的远端文件`
        );
      }

      this.appendLog(`使用云端快照获取远端列表: ${remoteFileCount} 个文件`);
      return remoteFiles;
    };

    const listRemote = async () => {
      this.appendLog('开始遍历群晖远端目录...');
      return client.listFiles(
        this.settings.remotePath,
        undefined,
        0,
        new Set<string>(),
        '',
        shouldIgnoreRemote
      );
    };

    try {
      const snapshotFiles = await fetchFromSnapshot();
      if (snapshotFiles) return { client, remoteFiles: snapshotFiles, remoteSource: 'snapshot' };
      return { client, remoteFiles: await listRemote(), remoteSource: 'list' };
    } catch (err: unknown) {
      // Fallback: if session still fails with expired code (105/106/107/119), rebuild client and retry once
      if (isSessionExpiredError(err)) {
        this.activeClient = null;
        client = await this.getAuthenticatedClient();
        const snapshotFiles = await fetchFromSnapshot();
        if (snapshotFiles) return { client, remoteFiles: snapshotFiles, remoteSource: 'snapshot' };
        return { client, remoteFiles: await listRemote(), remoteSource: 'list' };
      }
      throw err;
    }
  }

  private async executeLocalConflictCleanup(
    vaultAdapter: VaultAdapter,
    effectiveIgnore: string[],
    remoteBasePaths: Set<string>
  ): Promise<{ plan: LocalConflictCleanupPlan; trashedCount: number }> {
    const nonIgnoredLocal = this.getLocalFiles().filter((f) => !isIgnored(f.path, effectiveIgnore));
    const plan = await planLocalConflictCleanup(nonIgnoredLocal, remoteBasePaths, (p) =>
      vaultAdapter.readBinary(p)
    );
    let trashedCount = 0;
    for (const trashPath of plan.trashPaths) {
      await vaultAdapter.deleteFile(trashPath);
      trashedCount++;
    }
    return { plan, trashedCount };
  }

  private pruneZombieIndexEntries(
    updatedIndex: SyncIndex,
    remoteFiles: RemoteFileItem[],
    errorPaths: string[]
  ): SyncIndex {
    const postLocalFiles = this.getLocalFiles();
    const activePaths = new Set<string>([
      ...postLocalFiles.map((f) => f.path),
      ...remoteFiles.filter((f) => !f.isdir).map((f) => f.path),
      ...errorPaths,
    ]);
    const nowMs = Date.now();
    for (const key of Object.keys(updatedIndex)) {
      const entry = updatedIndex[key];
      // Tombstones survive pruning until their retention window expires
      if (entry?.deleted) {
        if (shouldDropTombstone(entry, nowMs)) {
          delete updatedIndex[key];
        }
        continue;
      }
      if (!activePaths.has(key)) {
        delete updatedIndex[key];
      }
    }
    return updatedIndex;
  }

  async runSafeRecovery(options?: { mode?: RecoveryMode }): Promise<void> {
    if (this.isSyncing) {
      new Notice(
        msg(
          'Sync or recovery is already in progress.',
          '当前正在同步或恢复中，请稍候。'
        )
      );
      return;
    }
    if (!this.validateSettingsConfigured()) return;

    const mode: RecoveryMode = options?.mode ?? 'align';
    this.ensureScopeAligned();
    this.consumePendingOperations();

    this.isSyncing = true;
    this.setStatusBar('syncing', msg('Scanning and recovering...', '正在扫描并安全恢复...'));
    await this.startOperationLog('=== 安全恢复开始 ===');
    this.appendLog(`恢复模式: ${mode}, 目标目录: ${this.settings.remotePath}`);

    const effectiveIgnore = this.getEffectiveIgnorePatterns();
    const vaultAdapter = this.getVaultAdapter();
    const cleanedConflictsAt = Date.now();
    const backupRunName = formatBackupTimestamp(cleanedConflictsAt);

    try {
      new Notice(
        msg(
          'Connecting to Synology NAS and scanning files for safe recovery...',
          '正在连接群晖 NAS 并安全扫描双端文件...'
        )
      );

      // Step 1: Reset cached connection first & verify reachability before mutating syncIndex
      this.resetActiveSession();
      let { client, remoteFiles } = await this.fetchRemoteFilesWithSessionFallback(effectiveIgnore);
      this.appendLog(`已获取远端列表: ${remoteFiles.length} 项`);

      // Step 2: Deduplicate & safely isolate both local (.trash) and remote (CopyMove backup) conflicts
      const localBeforeCleanup = this.getLocalFiles().filter(
        (f) => !isIgnored(f.path, effectiveIgnore)
      );
      const localBasePaths = new Set<string>(
        localBeforeCleanup.filter((f) => !isConflictFilePath(f.path)).map((f) => f.path)
      );
      const remotePart = partitionRemoteConflicts(remoteFiles, localBasePaths);

      const { plan, trashedCount } = await this.executeLocalConflictCleanup(
        vaultAdapter,
        effectiveIgnore,
        remotePart.remoteBasePaths
      );
      const movedRemoteConflictsCount = await archiveRemoteConflicts(
        client,
        this.settings.remotePath,
        remotePart.archivable,
        backupRunName
      );
      this.appendLog(
        `冲突清理: 本机移入回收站 ${trashedCount} 个, 群晖归档 ${movedRemoteConflictsCount} 个`
      );

      // Step 3: Optional in-place remote snapshot archive when rebuilding from current device
      let movedRebuildCount = 0;
      if (mode === 'rebuild') {
        const alreadyMovedPaths = new Set(
          remotePart.archivable.map((f) => f.fullRemotePath)
        );
        movedRebuildCount = await archiveRemoteTopLevelForRebuild(
          client,
          this.settings.remotePath,
          remoteFiles,
          backupRunName,
          [this.app.vault.configDir],
          alreadyMovedPaths
        );
      }

      // Refresh remote listing only when remote files were actually moved
      if (movedRemoteConflictsCount > 0 || movedRebuildCount > 0) {
        remoteFiles = (await this.fetchRemoteFilesWithSessionFallback(effectiveIgnore)).remoteFiles;
      }

      // Step 4: Baselineless content-verified reconciliation (0 silent overwrites; repairs 1970 mtimes)
      const localFiles = this.getLocalFiles();
      const rawDiff = computeDiff(localFiles, remoteFiles, effectiveIgnore, {});
      const seedIndex: SyncIndex = {};
      const safeDiff = await reconcileBaselineFreeDiff(
        rawDiff,
        client,
        vaultAdapter,
        seedIndex
      );

      const manager = new SyncManager(
        client,
        vaultAdapter,
        this.settings.remotePath,
        seedIndex
      );
      const report = await manager.executeSync(safeDiff, async (snapshot) => {
        this.syncIndex = snapshot;
        await this.saveSettings();
      });
      this.appendLog(
        `恢复执行完成: 上传 ${report.uploadedCount}, 下载 ${report.downloadedCount}, 重命名 ${report.renamedCount}, 冲突 ${report.conflictCount}, 失败 ${report.errors.length}`
      );
      for (const err of report.errors) {
        this.appendLog(`恢复错误: ${err.path}: ${err.error}`);
      }

      // Step 5: Publish recovery epoch marker to coordinate peers & persist clean baseline
      const nextEpoch = generateRecoveryEpoch(cleanedConflictsAt);
      try {
        await writeRecoveryMeta(client, this.settings.remotePath, {
          recoveryEpoch: nextEpoch,
          mode,
          cleanedConflictsAt,
        });
        this.lastSeenRecoveryEpoch = nextEpoch;
      } catch (metaErr: unknown) {
        report.errors.push({
          path: '.syno-sync-meta.json',
          error: metaErr instanceof Error ? metaErr.message : String(metaErr),
        });
      }

      if (report.updatedIndex) {
        this.syncIndex = this.pruneZombieIndexEntries(
          report.updatedIndex,
          remoteFiles,
          report.errors.map((e) => e.path)
        );
        await this.saveSettings();
      }

      if (report.errors.length > 0) {
        this.setStatusBar('partial-error');
        const firstErr = report.errors[0] ? ` (${report.errors[0].error})` : '';
        this.showRecoveryNotice(
          msg(
            `Recovery completed with ${report.errors.length} error(s): ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} ↔${report.renamedCount}.${firstErr}`,
            `安全恢复完成（部分失败 ${report.errors.length} 项）：清理本机冲突 ${trashedCount} 个，归档群晖冲突 ${movedRemoteConflictsCount} 个，↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} ↔${report.renamedCount}。${firstErr}`
          )
        );
        console.warn('[SynologySync] Safe recovery completed with errors:', report.errors);
      } else {
        this.hasPromptedConflictRecovery = true;
        this.setStatusBar('idle', 'Synced');
        const diffHintEn =
          plan.diffBasePaths.length > 0
            ? ` Historical diffs backed up in .trash & .syno-recovery-backups/${backupRunName}/ for: ${plan.diffBasePaths.slice(0, 3).join(', ')}${plan.diffBasePaths.length > 3 ? '...' : ''}.`
            : '';
        const diffHintZh =
          plan.diffBasePaths.length > 0
            ? ` 其中 ${plan.diffBasePaths.length} 篇含差异版本（${plan.diffBasePaths.slice(0, 3).join('、')}${plan.diffBasePaths.length > 3 ? ' 等' : ''}）已备留至本地回收站及群晖 .syno-recovery-backups/${backupRunName}/。`
            : '';
        const rebuildHintEn =
          mode === 'rebuild' && movedRebuildCount > 0
            ? ` Archived ${movedRebuildCount} remote root items.`
            : '';
        const rebuildHintZh =
          mode === 'rebuild' && movedRebuildCount > 0
            ? `，已归档原云端顶层项 ${movedRebuildCount} 个`
            : '';

        new Notice(
          msg(
            `✓ Recovery complete: cleaned ${trashedCount} local & ${movedRemoteConflictsCount} remote conflicts${rebuildHintEn}. Synced ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} ↔${report.renamedCount}.${diffHintEn}`,
            `✓ 一键安全恢复完成：清理本机冲突 ${trashedCount} 个、归档群晖冲突 ${movedRemoteConflictsCount} 个${rebuildHintZh}，同步 ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} ↔${report.renamedCount}。${diffHintZh}`
          ),
          12000
        );
      }
    } catch (e: unknown) {
      this.setStatusBar('error');
      this.activeClient = null;
      const errMsg = e instanceof Error ? e.message : String(e);
      this.appendLog(`安全恢复失败: ${errMsg}`);
      if (e instanceof Error && e.stack) {
        this.appendLog(`错误堆栈:\n${e.stack}`);
      }
      this.showRecoveryNotice(
        msg(
          `Safe recovery paused (existing sync index kept intact): ${errMsg}`,
          `安全恢复未能连上群晖（原有同步记录已完整保留）：${errMsg}`
        )
      );
      console.error('[SynologySync] Safe recovery failed:', e);
    } finally {
      this.isSyncing = false;
    }
  }

  async runSync(): Promise<void> {
    if (this.isSyncing) {
      new Notice(msg('Sync is already in progress.', '同步正在进行中，请稍候。'));
      return;
    }
    if (!this.validateSettingsConfigured()) return;

    this.ensureScopeAligned();
    const pendingOperations = this.consumePendingOperations();
    this.isSyncing = true;
    this.setStatusBar('syncing', msg('Fetching remote list...', '获取云端列表...'));
    this.updateProgressNotice(
      msg(
        'Connecting to Synology and fetching file list...',
        '正在连接群晖并获取文件列表...'
      ),
      true
    );
    await this.startOperationLog('=== 同步开始 ===');
    this.appendLog(`目标目录: ${this.settings.remotePath}`);

    const effectiveIgnore = this.getEffectiveIgnorePatterns();
    const vaultAdapter = this.getVaultAdapter();

    try {
      const { client, remoteFiles, remoteSource } =
        await this.fetchRemoteFilesWithSessionFallback(effectiveIgnore);
      this.appendLog(`已获取远端列表: ${remoteFiles.length} 项`);
      this.setStatusBar('syncing', msg('Comparing changes...', '比对差异中...'));
      this.updateProgressNotice(
        msg('Comparing local and remote changes...', '正在比对本地与云端差异...'),
        true
      );

      // Check recovery epoch coordinate file so peer recoveries cleanly converge this device too
      const remoteMeta = await readRecoveryMeta(client, this.settings.remotePath);
      let localFiles = this.getLocalFiles();
      let baselineForDiff: SyncIndex = this.syncIndex;
      let forceContentReconcile = false;
      let peerTrashedConflicts = 0;
      let peerTrashedStaleNotes = 0;

      if (remoteMeta && remoteMeta.recoveryEpoch !== this.lastSeenRecoveryEpoch) {
        const remoteBasePaths = partitionRemoteConflicts(remoteFiles, new Set()).remoteBasePaths;
        const { plan, trashedCount } = await this.executeLocalConflictCleanup(
          vaultAdapter,
          effectiveIgnore,
          remoteBasePaths
        );
        peerTrashedConflicts = trashedCount;

        if (trashedCount > 0) {
          const updatedBaseline = { ...baselineForDiff };
          for (const trashedPath of plan.trashPaths) {
            delete updatedBaseline[trashedPath];
          }
          baselineForDiff = updatedBaseline;
          localFiles = this.getLocalFiles();
        }

        if (remoteMeta.mode === 'rebuild') {
          const { trashPaths } = classifyPeerFilesOnRemoteRebuild(
            localFiles,
            remoteFiles,
            effectiveIgnore,
            baselineForDiff
          );
          for (const stalePath of trashPaths) {
            await vaultAdapter.deleteFile(stalePath);
            peerTrashedStaleNotes++;
          }
          if (peerTrashedStaleNotes > 0) {
            localFiles = this.getLocalFiles();
          }
          baselineForDiff = {};
          forceContentReconcile = true;
        }
      }

      // Guard against stale conflict copies re-uploaded by un-updated <= v1.3.7 devices
      const { filteredRemoteFiles, rejectedPaths } = filterStaleRemoteConflicts(
        remoteFiles,
        localFiles,
        baselineForDiff,
        remoteMeta?.cleanedConflictsAt
      );
      if (rejectedPaths.length > 0 && !this.hasPromptedStaleClientWarning) {
        this.hasPromptedStaleClientWarning = true;
        new Notice(
          msg(
            `Blocked ${rejectedPaths.length} legacy conflict copies uploaded by an older device. Please update that device's plugin to v1.3.8+.`,
            `已自动拦截 ${rejectedPaths.length} 个由旧版设备重新上传的历史冲突副本，建议将该设备插件升级至 v1.3.8+。`
          ),
          10000
        );
      }

      // Compute diff (with optional safe baselineless content check after peer rebuild)
      // Double insurance: the index-based fast result must match the real full scan;
      // when it does not (e.g. a file edited outside Obsidian), the full scan wins.
      let diff = computeDiff(
        localFiles,
        filteredRemoteFiles,
        effectiveIgnore,
        baselineForDiff,
        pendingOperations,
        { remoteFromSnapshot: remoteSource === 'snapshot' }
      );
      const indexLocalFiles = this.getIndexLocalFiles();
      if (indexLocalFiles.length > 0) {
        const fastDiff = computeDiff(
          indexLocalFiles,
          filteredRemoteFiles,
          effectiveIgnore,
          baselineForDiff,
          pendingOperations,
          { remoteFromSnapshot: remoteSource === 'snapshot' }
        );
        if (diffActionSignature(fastDiff) !== diffActionSignature(diff)) {
          this.appendLog('检测到本地文件变更未记录，已强制重新扫描。');
          new Notice(
            msg(
              'Unrecorded local changes detected; forced a full rescan.',
              '检测到本地文件变更未记录，已强制重新扫描。'
            ),
            8000
          );
        }
      }
      let managerIndex: SyncIndex = baselineForDiff;
      if (forceContentReconcile) {
        const seedIndex: SyncIndex = {};
        diff = await reconcileBaselineFreeDiff(diff, client, vaultAdapter, seedIndex);
        managerIndex = seedIndex;
      }

      // Snapshot says these files exist remotely but the listing lacks them: re-pull actual
      // remote state once, then keep the local copy under a conflict name instead of deleting.
      if (diff.snapshotConflicts && diff.snapshotConflicts.length > 0) {
        const remoteRoot = this.settings.remotePath.replace(/\/+$/, '');
        this.appendLog(
          `检测到 ${diff.snapshotConflicts.length} 个文件与云端快照不一致，正在重新拉取远端最新状态...`
        );
        const stillMissing: SyncActionItem[] = [];
        for (const item of diff.snapshotConflicts) {
          const info = await client
            .getRemoteFileInfo(`${remoteRoot}/${item.path}`)
            .catch(() => null);
          if (info && item.local) {
            diff.conflicts.push({
              path: item.path,
              action: 'conflict',
              local: item.local,
              remote: {
                path: item.path,
                fullRemotePath: `${remoteRoot}/${item.path}`,
                isdir: false,
                mtime: info.mtime,
                size: info.size,
                md5: info.md5,
              },
              reason: 'Snapshot out of sync with actual remote; kept both versions',
            });
          } else {
            stillMissing.push(item);
          }
        }
        diff.snapshotConflicts = stillMissing;
        this.appendLog(
          `远端实际状态核验完成: ${stillMissing.length} 个文件确认缺失，将保留本地副本为冲突文件`
        );
      }

      const renameTotal = (diff.renames?.length ?? 0) + (diff.folderRenames?.length ?? 0);
      const deleteTotal = diff.deletesRemote.length + diff.deletesLocal.length;
      const conflictTotal =
        diff.conflicts.length +
        (diff.renameConflicts?.length ?? 0) +
        (diff.snapshotConflicts?.length ?? 0);
      for (const item of diff.folderRenames ?? []) {
        this.appendLog(`检测到文件夹重命名: ${item.oldPath ?? ''} -> ${item.path}`);
      }
      for (const item of diff.renames ?? []) {
        this.appendLog(`检测到重命名: ${item.oldPath ?? ''} -> ${item.path}`);
      }
      this.appendLog(
        `差异计算完成: 重命名 ${renameTotal}, 上传 ${diff.uploads.length}, 下载 ${diff.downloads.length}, 删除 ${deleteTotal}, 冲突 ${conflictTotal}`
      );
      this.updateProgressNotice(
        msg(
          `Diff done: rename ${renameTotal}, upload ${diff.uploads.length}, download ${diff.downloads.length}, delete ${deleteTotal}`,
          `差异计算完成：待重命名 ${renameTotal} 个，上传 ${diff.uploads.length} 个，下载 ${diff.downloads.length} 个，删除 ${deleteTotal} 个`
        ),
        true
      );

      const remoteFileCount = filteredRemoteFiles.filter(
        (f) => !f.isdir && !isIgnored(f.path, effectiveIgnore)
      ).length;
      const trackedLocalCount = localFiles.filter(
        (f) => !isIgnored(f.path, effectiveIgnore) && Boolean(baselineForDiff[f.path])
      ).length;
      if (
        isSuspiciousMassLocalDeletion(
          remoteFileCount,
          trackedLocalCount,
          diff.deletesLocal.length
        )
      ) {
        this.appendLog('安全保护已暂停同步：远端目录为空但本地仍有笔记');
        this.hideProgressNotice();
        this.setStatusBar('partial-error');
        this.showRecoveryNotice(
          msg(
            'Sync paused for safety: Synology folder is empty while your vault has local notes.',
            '安全保护已暂停同步：群晖远端目录为空但本地仍有笔记，请点击安全恢复重新对齐或上传。'
          ),
          14000
        );
        return;
      }

      // Execute sync
      const manager = new SyncManager(
        client,
        vaultAdapter,
        this.settings.remotePath,
        managerIndex
      );
      const totalOperations =
        renameTotal +
        diff.uploads.length +
        diff.downloads.length +
        conflictTotal +
        deleteTotal;
      let completedOperations = 0;
      const onProgress = (progress: SyncProgress) => {
        completedOperations++;
        const counter = `${completedOperations}/${totalOperations}`;
        const verb =
          progress.phase === 'rename'
            ? msg('Renaming', '正在重命名')
            : progress.phase === 'upload'
              ? msg('Uploading', '正在上传')
              : progress.phase === 'download'
                ? msg('Downloading', '正在下载')
                : progress.phase === 'delete'
                  ? msg('Deleting', '正在删除')
                  : msg('Resolving conflict', '正在处理冲突');
        this.appendLog(`${verb} (${counter}): ${progress.path}`);
        this.setStatusBar(
          'syncing',
          msg(`Executing (${counter})...`, `正在执行 (${counter})...`)
        );
        this.updateProgressNotice(
          msg(
            `${verb}: ${counter} (${progress.path})`,
            `${verb}：${counter}（${progress.path}）`
          )
        );
      };

      this.appendLog('开始执行同步操作...');
      const report = await manager.executeSync(diff, undefined, onProgress);
      for (const err of report.errors) {
        this.appendLog(`错误: ${err.path}: ${err.error}`);
      }
      this.appendLog(
        `同步完成: 上传 ${report.uploadedCount}, 下载 ${report.downloadedCount}, 重命名 ${report.renamedCount}, 冲突 ${report.conflictCount}, 删除 ${report.deletedRemoteCount + report.deletedLocalCount}, 失败 ${report.errors.length}`
      );
      this.hideProgressNotice();

      // Clean zombie index entries (deleted on both sides) & persist syncIndex
      if (report.updatedIndex) {
        this.syncIndex = this.pruneZombieIndexEntries(
          report.updatedIndex,
          filteredRemoteFiles,
          report.errors.map((e) => e.path)
        );
        if (remoteMeta && report.errors.length === 0) {
          this.lastSeenRecoveryEpoch = remoteMeta.recoveryEpoch;
        }
        await this.saveSettings();
      }

      if (peerTrashedConflicts > 0 || peerTrashedStaleNotes > 0) {
        new Notice(
          msg(
            `Aligned with recent recovery on another device: moved ${peerTrashedConflicts} redundant conflict copies and ${peerTrashedStaleNotes} removed notes to .trash.`,
            `检测到其他设备已完成恢复：已自动将本机 ${peerTrashedConflicts} 个历史冲突副本与 ${peerTrashedStaleNotes} 篇已移除旧笔记安全移入回收站。`
          ),
          10000
        );
      }

      if (report.errors.length > 0) {
        this.setStatusBar('partial-error');
        const firstErr = report.errors[0] ? ` (${report.errors[0].error})` : '';
        this.showRecoveryNotice(
          msg(
            `Sync finished with errors: ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} ↔${report.renamedCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount} ❌${report.errors.length} failed.${firstErr}`,
            `同步完成（部分失败）：↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} ↔${report.renamedCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount} ❌${report.errors.length} 项失败。${firstErr}`
          ),
          12000
        );
        console.warn('[SynologySync] Sync completed with errors:', report.errors);
      } else {
        this.setStatusBar('idle', 'Synced');
        new Notice(
          msg(
            `Sync done: ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} ↔${report.renamedCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount}`,
            `同步完成：↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} ↔${report.renamedCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount}`
          )
        );

        // Single-session gentle prompt if legacy conflict accumulation (>= 5) is present
        if (!this.hasPromptedConflictRecovery) {
          const postLocalConflicts = this.countLocalConflictFiles();
          const remoteConflictCount = filteredRemoteFiles.filter(
            (f) => !f.isdir && !isIgnored(f.path, effectiveIgnore) && isConflictFilePath(f.path)
          ).length;
          const totalLegacyConflicts = Math.max(postLocalConflicts, remoteConflictCount);
          if (totalLegacyConflicts >= 5) {
            this.hasPromptedConflictRecovery = true;
            this.showRecoveryNotice(
              msg(
                `Found ${totalLegacyConflicts} legacy conflict copies in your vault.`,
                `检测到库中残留 ${totalLegacyConflicts} 个历史冲突副本，可一键自动去重整理。`
              ),
              14000
            );
          }
        }
      }
    } catch (e: unknown) {
      this.hideProgressNotice();
      this.setStatusBar('error');
      const errMsg = e instanceof Error ? e.message : String(e);
      this.appendLog(`同步失败: ${errMsg}`);
      if (e instanceof Error && e.stack) {
        this.appendLog(`错误堆栈:\n${e.stack}`);
      }
      this.showRecoveryNotice(msg(`Sync failed: ${errMsg}`, `同步失败：${errMsg}`));
      console.error('[SynologySync]', e);
      // Reset cached client so next sync re-probes network route
      this.activeClient = null;
    } finally {
      this.hideProgressNotice();
      this.isSyncing = false;
    }
  }
}

