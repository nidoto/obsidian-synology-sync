import { describe, it, expect, vi } from 'vitest';
import {
  entriesToRemoteFiles,
  isCloudSnapshotSuspicious,
  parseCloudSnapshot,
  serializeCloudSnapshot,
  snapshotEntriesFromIndex,
} from '../src/sync/cloud-snapshot';
import { SyncManager, VaultAdapter } from '../src/sync/sync-manager';
import { SynologyApiClient } from '../src/syno/api-client';
import { CLOUD_SNAPSHOT_FILE_NAME, DiffResult } from '../src/types';

const ENTRY = {
  path: 'notes/idea.md',
  size: 42,
  mtime: 1730000000,
  isdir: false,
};

describe('cloud snapshot', () => {
  it('round-trips the generator-script bare-array format', () => {
    const buffer = serializeCloudSnapshot([ENTRY]);
    const text = new TextDecoder().decode(buffer);
    expect(text).toBe(JSON.stringify([ENTRY]));
    expect(parseCloudSnapshot(text)).toEqual([ENTRY]);
  });

  it('still accepts the legacy { version, files } payload', () => {
    const text = JSON.stringify({ version: 1, files: [ENTRY] });
    expect(parseCloudSnapshot(text)).toEqual([ENTRY]);
  });

  it('rejects malformed payloads', () => {
    expect(parseCloudSnapshot('not json')).toBeNull();
    expect(parseCloudSnapshot(JSON.stringify({ version: 1 }))).toBeNull();
    expect(parseCloudSnapshot(JSON.stringify([{ path: 'x' }]))).toBeNull();
  });

  it('builds seconds-based entries from index, skipping tombstones', () => {
    const entries = snapshotEntriesFromIndex({
      'notes/idea.md': {
        localMtime: 1,
        remoteMtime: 1730000000000,
        size: 3,
      },
      'notes/old.md': {
        localMtime: 1,
        remoteMtime: 2,
        size: 3,
        deleted: true,
      },
    });

    expect(entries).toEqual([
      { path: 'notes/idea.md', size: 3, mtime: 1730000000, isdir: false },
    ]);
  });

  it('converts seconds back to millisecond RemoteFileItems', () => {
    expect(entriesToRemoteFiles([ENTRY], '/homes/user/Vault/')).toEqual([
      {
        path: 'notes/idea.md',
        fullRemotePath: '/homes/user/Vault/notes/idea.md',
        isdir: false,
        mtime: 1730000000000,
        size: 42,
      },
    ]);
  });

  it('flags snapshots that are far smaller than expected', () => {
    expect(isCloudSnapshotSuspicious(0, 0)).toBe(false);
    expect(isCloudSnapshotSuspicious(0, 10)).toBe(true);
    expect(isCloudSnapshotSuspicious(99, 1000)).toBe(true);
    expect(isCloudSnapshotSuspicious(100, 1000)).toBe(false);
    expect(isCloudSnapshotSuspicious(1000, 1000)).toBe(false);
  });
});

describe('SyncManager cloud snapshot upload', () => {
  const makeVault = (): VaultAdapter => ({
    readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(4)),
    writeBinaryAtomic: vi.fn().mockResolvedValue(1730000000000),
    deleteFile: vi.fn(),
  });

  it('uploads a fresh snapshot under _synology-sync after a clean sync', async () => {
    const mockVault = makeVault();
    const uploadFile = vi.fn().mockResolvedValue(undefined);
    const ensureRemoteFolder = vi.fn().mockResolvedValue('/homes/user/Vault/_synology-sync');
    const mockApiClient = {
      uploadFile,
      ensureRemoteFolder,
      getRemoteFileInfo: vi.fn().mockResolvedValue(null),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [
        {
          path: 'test.md',
          action: 'upload',
          local: { path: 'test.md', mtime: 1730000000000, size: 4 },
        },
      ],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.errors).toHaveLength(0);
    expect(ensureRemoteFolder).toHaveBeenCalledWith(
      '/homes/user/Vault',
      '_synology-sync'
    );

    const snapshotCall = uploadFile.mock.calls.find(
      (call) => call[1] === CLOUD_SNAPSHOT_FILE_NAME
    );
    expect(snapshotCall).toBeDefined();
    expect(snapshotCall?.[0]).toBe('/homes/user/Vault/_synology-sync');

    const decoded = JSON.parse(
      new TextDecoder().decode(snapshotCall?.[2] as ArrayBuffer)
    );
    expect(decoded).toEqual([
      { path: 'test.md', size: 4, mtime: 1730000000, isdir: false },
    ]);
  });

  it('does not upload a snapshot when the sync had errors', async () => {
    const mockVault = makeVault();
    const uploadFile = vi.fn().mockRejectedValue(new Error('network down'));
    const ensureRemoteFolder = vi.fn().mockResolvedValue('/homes/user/Vault/_synology-sync');
    const mockApiClient = {
      uploadFile,
      ensureRemoteFolder,
      getRemoteFileInfo: vi.fn().mockResolvedValue(null),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const report = await manager.executeSync({
      uploads: [{ path: 'test.md', action: 'upload' }],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    });

    expect(report.errors.length).toBeGreaterThan(0);
    expect(ensureRemoteFolder).not.toHaveBeenCalled();
  });
});
