import { describe, it, expect } from 'vitest';
import {
  computeSimpleDiff,
  simpleDiffSignature,
  simpleDiffsEqual,
} from '../src/sync/simple-diff';
import { LocalFileItem, RemoteFileItem } from '../src/types';

function local(path: string, mtimeMs: number, size: number): LocalFileItem {
  return { path, mtime: mtimeMs, size };
}

function remote(
  path: string,
  mtimeMs: number,
  size: number,
  isdir = false
): RemoteFileItem {
  return {
    path,
    fullRemotePath: `/vault/${path}`,
    isdir,
    mtime: mtimeMs,
    size,
  };
}

describe('computeSimpleDiff', () => {
  it('splits files into localOnly, remoteOnly and different', () => {
    const result = computeSimpleDiff(
      [
        local('only-local.md', 1_700_000_000_000, 10),
        local('same.md', 1_700_000_000_000, 10),
        local('changed-size.md', 1_700_000_000_000, 11),
        local('changed-mtime.md', 1_700_000_002_000, 10),
      ],
      [
        remote('same.md', 1_700_000_000_000, 10),
        remote('changed-size.md', 1_700_000_000_000, 10),
        remote('changed-mtime.md', 1_700_000_000_000, 10),
        remote('only-remote.md', 1_700_000_000_000, 10),
      ]
    );

    expect(result.localOnly.map((e) => e.path)).toEqual(['only-local.md']);
    expect(result.remoteOnly.map((e) => e.path)).toEqual(['only-remote.md']);
    expect(result.different.map((e) => e.path)).toEqual([
      'changed-mtime.md',
      'changed-size.md',
    ]);
    expect(result.different[0].local?.path).toBe('changed-mtime.md');
    expect(result.different[0].remote?.path).toBe('changed-mtime.md');
  });

  it('compares mtime at second precision', () => {
    const result = computeSimpleDiff(
      [local('note.md', 1_700_000_000_900, 5)],
      [remote('note.md', 1_700_000_000_100, 5)]
    );
    expect(result.different).toHaveLength(0);
    expect(result.localOnly).toHaveLength(0);
    expect(result.remoteOnly).toHaveLength(0);
  });

  it('treats sub-second mismatch as unchanged and ignores directories', () => {
    const result = computeSimpleDiff([], [remote('folder', 1_700_000_000_000, 0, true)]);
    expect(result.remoteOnly).toHaveLength(0);
    expect(result.localOnly).toHaveLength(0);
    expect(result.different).toHaveLength(0);
  });

  it('sorts each group by path', () => {
    const result = computeSimpleDiff(
      [local('b.md', 1000, 1), local('a.md', 1000, 1)],
      [remote('d.md', 1000, 1), remote('c.md', 1000, 1)]
    );
    expect(result.localOnly.map((e) => e.path)).toEqual(['a.md', 'b.md']);
    expect(result.remoteOnly.map((e) => e.path)).toEqual(['c.md', 'd.md']);
  });

  it('compares signatures order-independently', () => {
    const a = computeSimpleDiff(
      [local('b.md', 1000, 1), local('a.md', 1000, 1)],
      []
    );
    const b = computeSimpleDiff(
      [local('a.md', 1000, 1), local('b.md', 1000, 1)],
      []
    );
    expect(simpleDiffSignature(a)).toBe(simpleDiffSignature(b));
    expect(simpleDiffsEqual(a, b)).toBe(true);
  });

  it('detects stale index when real mtime differs', () => {
    const remoteFiles = [remote('note.md', 1_700_000_000_000, 10)];
    const indexFiles = [local('note.md', 1_700_000_000_000, 10)];
    const diskFiles = [local('note.md', 1_700_000_500_000, 10)];
    expect(simpleDiffsEqual(
      computeSimpleDiff(indexFiles, remoteFiles),
      computeSimpleDiff(diskFiles, remoteFiles)
    )).toBe(false);
  });
});
