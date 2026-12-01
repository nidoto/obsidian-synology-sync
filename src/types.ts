export interface SynoSyncSettings {
  quickConnectId: string;
  lanAddress: string;
  account: string;
  password: string;
  otpCode: string;
  deviceId?: string;
  deviceName?: string;
  remotePath: string;
  autoSyncOnStartup: boolean;
  syncIntervalMinutes: number; // 0 = disabled, 5, 15, 30
  showDetailedProgress: boolean;
  ignorePatterns: string[];
}

export const DEFAULT_DEVICE_NAME = 'Obsidian_Sync';

/** Remote tree snapshot used to skip recursive List API calls on large vaults. */
export const CLOUD_SNAPSHOT_FOLDER_NAME = '_synology-sync';
export const CLOUD_SNAPSHOT_FILE_NAME = '.syno-tree-snapshot.json';

export const DEFAULT_SETTINGS: SynoSyncSettings = {
  quickConnectId: '',
  lanAddress: '',
  account: '',
  password: '',
  otpCode: '',
  remotePath: '/homes',
  autoSyncOnStartup: true,
  syncIntervalMinutes: 0,
  showDetailedProgress: true,
  ignorePatterns: [
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
    '.git/**',
    '#recycle/**',
    '@eaDir/**',
    '_synology-sync/**',
    '__pycache__/**',
    'node_modules/**',
    '.venv/**',
    '.syno-tree-snapshot.json',
    '*.tmp',
  ],
};

export interface RemoteFileItem {
  path: string;           // 相对库根目录路径，例如 "Notes/idea.md"
  fullRemotePath: string; // 完整群晖路径，例如 "/homes/user/Vault/Notes/idea.md"
  isdir: boolean;
  mtime: number;          // 毫秒级 Unix 时间戳
  size: number;
  md5?: string;
}

export interface LocalFileItem {
  path: string;           // 相对库根目录路径
  mtime: number;          // 毫秒级时间戳
  size: number;
  md5?: string;
}

export type SyncActionType =
  | 'upload'
  | 'download'
  | 'conflict'
  | 'delete_remote'
  | 'delete_local'
  | 'rename_remote'
  | 'skip';

export interface SyncActionItem {
  path: string;
  action: SyncActionType;
  local?: LocalFileItem;
  remote?: RemoteFileItem;
  oldPath?: string;
  remoteFiles?: RemoteFileItem[];
  reason?: string;
}

export type PendingOperationType = 'rename' | 'delete' | 'create';

/**
 * A vault operation captured between sync cycles. Only renames feed the optimistic-lock
 * pipeline; creates/deletes stay recorded for observability and ordering.
 */
export interface PendingOperation {
  type: PendingOperationType;
  path: string;
  oldPath?: string;
  isDir?: boolean;
  at: number;
}

export interface SyncIndexEntry {
  localMtime: number;
  remoteMtime: number;
  size: number;
  md5?: string;
  deleted?: boolean;
  deletedAt?: number;
  /** Remote-only copy intentionally kept after a rename conflict (never delete or download it). */
  preservedRemote?: boolean;
}

export type SyncIndex = Record<string, SyncIndexEntry>;

export interface DiffResult {
  uploads: SyncActionItem[];
  downloads: SyncActionItem[];
  conflicts: SyncActionItem[];
  deletesRemote: SyncActionItem[];
  deletesLocal: SyncActionItem[];
  renames?: SyncActionItem[];
  folderRenames?: SyncActionItem[];
  renameConflicts?: SyncActionItem[];
  /** Files whose remote copy vanished from the (possibly stale) snapshot: keep local as conflict copy. */
  snapshotConflicts?: SyncActionItem[];
  skips: SyncActionItem[];
}

export type RecoveryMode = 'align' | 'rebuild';

export interface RecoveryMeta {
  recoveryEpoch: string;
  mode: RecoveryMode;
  cleanedConflictsAt: number;
}

