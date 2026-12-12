import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';

const FINGERPRINT_UNREADABLE = '<unreadable>';
const FINGERPRINT_DIRECTORY = '<directory>';

export function isTeamInternalPath(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  return norm === '.ai-team' || norm.startsWith('.ai-team/');
}

export function gitRepoRoot(cwd) {
  try {
    return (
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd,
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

export function gitStatusEntries(cwd) {
  try {
    const buf = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
      cwd,
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
    const fields = new TextDecoder('utf-8', { fatal: true })
      .decode(buf)
      .split('\0')
      .filter(f => f.length > 0);
    const entries = [];
    for (let i = 0; i < fields.length; i += 1) {
      const raw = fields[i];
      const status = raw.slice(0, 2);
      const path = raw.slice(3);
      let origin = null;
      if (status.includes('R') || status.includes('C')) {
        i += 1;
        origin = fields[i] ?? null;
      }
      if (!isTeamInternalPath(path)) {
        entries.push({ status, path, origin });
      }
    }
    return entries;
  } catch {
    return null;
  }
}

function fingerprintFile(absPath) {
  let stats;
  try {
    stats = lstatSync(absPath);
  } catch (err) {
    return err?.code === 'ENOENT' ? 'absent' : FINGERPRINT_UNREADABLE;
  }
  if (stats.isSymbolicLink()) {
    try {
      return `symlink:${readlinkSync(absPath, { encoding: 'buffer' }).toString('hex')}`;
    } catch {
      return FINGERPRINT_UNREADABLE;
    }
  }
  if (stats.isDirectory()) return FINGERPRINT_DIRECTORY;
  if (!stats.isFile()) return FINGERPRINT_UNREADABLE;

  let fd;
  try {
    const hash = createHash('sha256');
    fd = openSync(absPath, 'r');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
    return `file:${(stats.mode & 0o7777).toString(8)}:${hash.digest('hex')}`;
  } catch {
    return FINGERPRINT_UNREADABLE;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
  }
}

function gitIndexStages(root, paths) {
  if (paths.length === 0) return new Map();
  try {
    const buf = execFileSync('git', ['ls-files', '--stage', '-z'], {
      cwd: root,
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
    const wanted = new Set(paths);
    const map = new Map(paths.map(p => [p, []]));
    for (const field of new TextDecoder('utf-8', { fatal: true }).decode(buf).split('\0')) {
      if (!field) continue;
      const tab = field.indexOf('\t');
      if (tab === -1) return null;
      const p = field.slice(tab + 1);
      if (wanted.has(p)) map.get(p).push(field.slice(0, tab));
    }
    return map;
  } catch {
    return null;
  }
}

export function captureGitBaseline(cwd) {
  const root = gitRepoRoot(cwd);
  if (!root) return null;
  const entries = gitStatusEntries(cwd);
  if (!entries) return null;

  const dirtyPaths = new Set();
  for (const e of entries) {
    dirtyPaths.add(e.path);
    if (e.status.includes('R') && e.origin && !isTeamInternalPath(e.origin)) {
      dirtyPaths.add(e.origin);
    }
  }

  const list = [...dirtyPaths];
  const indexMap = gitIndexStages(root, list);
  const prints = new Map();
  let complete = indexMap !== null;

  for (const rel of list) {
    const fp = fingerprintFile(join(root, rel));
    if (fp === FINGERPRINT_UNREADABLE || fp === FINGERPRINT_DIRECTORY) complete = false;
    prints.set(rel, { file: fp, index: indexMap?.get(rel) ?? null });
  }

  return { root, entries, prints, complete };
}

export function compareGitAfterRun(cwd, before) {
  if (!before) {
    return { available: false, touchedDuringTurn: [], readOnlyViolation: null };
  }
  const afterEntries = gitStatusEntries(cwd);
  if (!afterEntries) {
    return { available: false, touchedDuringTurn: [], readOnlyViolation: null };
  }

  const beforeMap = new Map(before.entries.map(e => [e.path, `${e.status}:${e.origin ?? ''}`]));
  const afterMap = new Map(afterEntries.map(e => [e.path, `${e.status}:${e.origin ?? ''}`]));
  const touched = new Set();

  for (const [p, sig] of afterMap) {
    if (beforeMap.get(p) !== sig) touched.add(p);
  }
  for (const p of beforeMap.keys()) {
    if (!afterMap.has(p)) touched.add(p);
  }

  const baselinePaths = [...before.prints.keys()];
  const afterIndexMap = gitIndexStages(before.root, baselinePaths);
  let complete = before.complete && afterIndexMap !== null;

  for (const [rel, prev] of before.prints) {
    const currFile = fingerprintFile(join(before.root, rel));
    if (currFile === FINGERPRINT_UNREADABLE || currFile === FINGERPRINT_DIRECTORY) complete = false;

    const fileKnown = prev.file !== FINGERPRINT_UNREADABLE && currFile !== FINGERPRINT_UNREADABLE;
    const fileChanged =
      fileKnown &&
      !(prev.file === FINGERPRINT_DIRECTORY && currFile === FINGERPRINT_DIRECTORY) &&
      currFile !== prev.file;

    const currIdx = afterIndexMap?.get(rel) ?? null;
    const idxChanged =
      prev.index !== null && currIdx !== null && JSON.stringify(prev.index) !== JSON.stringify(currIdx);

    if (fileChanged || idxChanged) {
      touched.add(rel);
    }
  }

  const touchedList = [...touched].sort();
  const readOnlyViolation = touchedList.length > 0 ? true : complete ? false : null;

  return { available: true, touchedDuringTurn: touchedList, readOnlyViolation };
}

export function getGitSnapshot(cwd) {
  const status = spawnSync('git', ['status', '--short'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  if (status.status !== 0) return null;
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  const diffStat = spawnSync('git', ['diff', '--stat'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  return {
    branch: branch.status === 0 ? (branch.stdout || '').trim() : null,
    statusShort: (status.stdout || '').trim(),
    diffStat: (diffStat.stdout || '').trim(),
  };
}

export function getGitDetailedDiff(cwd) {
  const snap = getGitSnapshot(cwd);
  if (!snap) {
    return { isGitRepo: false, branch: null, files: [], diff: '' };
  }
  const entries = gitStatusEntries(cwd) || [];
  const diffRes = spawnSync('git', ['diff', '--no-color'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const cachedRes = spawnSync('git', ['diff', '--cached', '--no-color'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const combined = [
    cachedRes.stdout?.trim() ? `# Staged Changes\n${cachedRes.stdout.trim()}` : '',
    diffRes.stdout?.trim() || '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    isGitRepo: true,
    branch: snap.branch,
    files: entries.map(e => ({ status: e.status.trim() || '??', path: e.path })),
    diff: combined.slice(0, 120_000),
  };
}

export function formatGitAuditLines(gitCheck, isReadOnly) {
  const lines = [];
  if (!gitCheck.available) {
    if (isReadOnly) {
      lines.push('- **Read-Only Git Tripwire:** `unknown` (workspace is not a Git repo or Git inspection incomplete)');
    }
    return lines;
  }

  if (isReadOnly) {
    if (gitCheck.readOnlyViolation === true) {
      lines.push(
        `- **Read-Only Git Tripwire:** \`VIOLATION DETECTED\` — files modified during read-only turn: ${gitCheck.touchedDuringTurn
          .map(f => `\`${f}\``)
          .join(', ')}`
      );
    } else if (gitCheck.readOnlyViolation === false) {
      lines.push('- **Read-Only Git Tripwire:** `clean` (no Git-visible modifications)');
    } else {
      lines.push('- **Read-Only Git Tripwire:** `unknown` (incomplete coverage)');
    }
  } else {
    lines.push(
      gitCheck.touchedDuringTurn.length > 0
        ? `- **Touched Files (Git delta):** ${gitCheck.touchedDuringTurn.map(f => `\`${f}\``).join(', ')}`
        : '- **Touched Files (Git delta):** _(none detected)_'
    );
  }
  return lines;
}
