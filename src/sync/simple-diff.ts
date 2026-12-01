import { LocalFileItem, RemoteFileItem } from '../types';

export interface SimpleDiffEntry {
  path: string;
  local?: LocalFileItem;
  remote?: RemoteFileItem;
}

export interface SimpleDiffResult {
  localOnly: SimpleDiffEntry[];
  remoteOnly: SimpleDiffEntry[];
  different: SimpleDiffEntry[];
}

function toSeconds(mtimeMs: number): number {
  return Number.isFinite(mtimeMs) && mtimeMs > 0 ? Math.floor(mtimeMs / 1000) : 0;
}

/** Plain three-way comparison used by the diff preview and force-override flows. */
export function computeSimpleDiff(
  localFiles: LocalFileItem[],
  remoteFiles: RemoteFileItem[]
): SimpleDiffResult {
  const localMap = new Map<string, LocalFileItem>();
  for (const file of localFiles) {
    if (file.path) localMap.set(file.path, file);
  }
  const remoteMap = new Map<string, RemoteFileItem>();
  for (const file of remoteFiles) {
    if (!file.isdir && file.path) remoteMap.set(file.path, file);
  }

  const localOnly: SimpleDiffEntry[] = [];
  const remoteOnly: SimpleDiffEntry[] = [];
  const different: SimpleDiffEntry[] = [];

  for (const [path, local] of localMap) {
    const remote = remoteMap.get(path);
    if (!remote) {
      localOnly.push({ path, local });
    } else if (toSeconds(local.mtime) !== toSeconds(remote.mtime) || local.size !== remote.size) {
      different.push({ path, local, remote });
    }
  }

  for (const [path, remote] of remoteMap) {
    if (!localMap.has(path)) remoteOnly.push({ path, remote });
  }

  const byPath = (a: SimpleDiffEntry, b: SimpleDiffEntry) => a.path.localeCompare(b.path);
  localOnly.sort(byPath);
  remoteOnly.sort(byPath);
  different.sort(byPath);

  return { localOnly, remoteOnly, different };
}

/** Order-independent signature of a simple diff, used to compare fast vs full scans. */
export function simpleDiffSignature(result: SimpleDiffResult): string {
  const parts = [
    ...result.localOnly.map((entry) => `local:${entry.path}`),
    ...result.remoteOnly.map((entry) => `remote:${entry.path}`),
    ...result.different.map((entry) => `different:${entry.path}`),
  ];
  return parts.sort().join('\n');
}

export function simpleDiffsEqual(a: SimpleDiffResult, b: SimpleDiffResult): boolean {
  return simpleDiffSignature(a) === simpleDiffSignature(b);
}
