import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

export interface AgyHomesSnapshot {
  dir: string;
  subdirs: string[];
  profiles: Map<string, Map<string, string>>;
}

export interface HubHomeSnapshot {
  dir: string;
  exists: boolean;
  entries: string[];
  /** Checksums of sensitive files that must not be created or modified by tests. */
  sensitiveChecksums: Map<string, string | null>;
  hubDbExists: boolean;
  hubDbWalExists: boolean;
  hubDbShmExists: boolean;
  /** Checksums of hub.db, hub.db-wal, and hub.db-shm files at snapshot time. */
  hubDbFileChecksums: Map<string, string | null>;
  /** Table names present in hub.db at snapshot time, used to report which tables changed. */
  hubDbTables: string[];
  /**
   * Per-table row checksums: SHA-256 of all serialised rows for each table.
   * Used to detect INSERT/UPDATE/DELETE in existing tables and emit a warning.
   */
  hubDbTableChecksums: Map<string, string>;
}

// Sensitive entries: tests must never create or modify these.
const SENSITIVE_FILES = ['config.json', 'token'];
const SENSITIVE_DIRS = ['secrets', 'profiles'];

// Runtime entries (directories and files) that the daemon or deploy process may
// create in the real hub home while tests are running. These include daemon
// runtime directories (reports, tracker, logs) and deploy/web runtime entries.
const ALLOWED_HUB_RUNTIME_ENTRIES = new Set([
  'deploy-push-state.json',
  'deploy-restart.json',
  'logs',
  'reports',
  'tracker',
  'web',
]);

export function isIgnoredHubEntry(name: string): boolean {
  if (name.startsWith('web-staging-')) return true;
  if (name.startsWith('web-previous-')) return true;
  if (ALLOWED_HUB_RUNTIME_ENTRIES.has(name)) return true;
  return false;
}

export function findUnexpectedHubEntries(before: string[], after: string[]): string[] {
  const beforeSet = new Set(before);
  const newEntries = after.filter((name) => !beforeSet.has(name));
  return newEntries.filter((name) => !isIgnoredHubEntry(name));
}

export function findHubEntryChanges(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: after.filter((name) => !beforeSet.has(name)),
    removed: before.filter((name) => !afterSet.has(name)),
  };
}

export function getHubEntries(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

export function getHubDbTables(dbPath: string): string[] {
  if (!fs.existsSync(dbPath)) return [];
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
      return rows.map((r) => r.name);
    } catch { return []; }
  } catch {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

/**
 * Computes a per-table checksum by serialising all rows with JSON.stringify and
 * hashing them. This detects INSERT/UPDATE/DELETE without reading sensitive
 * content (we hash the serialised form, never log it).
 */
export function getHubDbTableChecksums(dbPath: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!fs.existsSync(dbPath)) return result;
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    let tables: string[];
    try {
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
      tables = rows.map((r) => r.name);
    } catch { return result; }
    for (const table of tables) {
      try {
        // Sort serialized row strings so row traversal order does not affect the checksum.
        const rows = db.prepare(`SELECT * FROM "${table}"`).all();
        const rowStrings = rows.map((r) => JSON.stringify(r)).sort();
        const hash = crypto.createHash('sha256');
        for (const str of rowStrings) {
          hash.update(str);
        }
        result.set(table, hash.digest('hex'));
      } catch { /* skip unreadable tables */ }
    }
  } catch {
    return result;
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
  return result;
}

function getChecksum(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  try { return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'); } catch { return null; }
}

const HUB_DB_FILES = ['hub.db', 'hub.db-wal', 'hub.db-shm'] as const;

function getSensitiveChecksums(dir: string): Map<string, string | null> {
  const checksums = new Map<string, string | null>();
  for (const name of SENSITIVE_FILES) {
    checksums.set(name, getChecksum(path.join(dir, name)));
  }
  for (const name of SENSITIVE_DIRS) {
    const dirPath = path.join(dir, name);
    if (fs.existsSync(dirPath)) {
      try {
        const hash = crypto.createHash('sha256');
        const entries = fs.readdirSync(dirPath, { recursive: true }).map(String).sort();
        hash.update(entries.join('\n'));
        for (const entry of entries) {
          const entryPath = path.join(dirPath, entry);
          try {
            const stat = fs.statSync(entryPath);
            if (stat.isFile()) hash.update(fs.readFileSync(entryPath));
          } catch { /* skip unreadable */ }
        }
        checksums.set(name, hash.digest('hex'));
      } catch {
        checksums.set(name, null);
      }
    } else {
      checksums.set(name, null);
    }
  }
  return checksums;
}

export function getHubSnapshot(dir: string): HubHomeSnapshot {
  const exists = fs.existsSync(dir);
  const dbPath = path.join(dir, 'hub.db');
  const hubDbExists = exists && fs.existsSync(dbPath);
  const hubDbFileChecksums = new Map<string, string | null>();
  if (exists) {
    for (const file of HUB_DB_FILES) {
      hubDbFileChecksums.set(file, getChecksum(path.join(dir, file)));
    }
  }
  return {
    dir,
    exists,
    entries: exists ? getHubEntries(dir) : [],
    sensitiveChecksums: exists ? getSensitiveChecksums(dir) : new Map(),
    hubDbExists,
    hubDbWalExists: exists && fs.existsSync(path.join(dir, 'hub.db-wal')),
    hubDbShmExists: exists && fs.existsSync(path.join(dir, 'hub.db-shm')),
    hubDbFileChecksums,
    hubDbTables: hubDbExists ? getHubDbTables(dbPath) : [],
    hubDbTableChecksums: hubDbExists ? getHubDbTableChecksums(dbPath) : new Map(),
  };
}

export function verifyHubHomeSafety(snap: HubHomeSnapshot, currentDir: string = snap.dir): void {
  const currentExists = fs.existsSync(currentDir);

  if (!snap.exists && currentExists) {
    throw new Error(
      `SAFETY NET VIOLATION: ${currentDir} was created during test execution! Tests must use temporary directory.`,
    );
  }

  if (snap.exists && currentExists) {
    const currentEntries = getHubEntries(currentDir);
    const changes = findHubEntryChanges(snap.entries, currentEntries);

    // hub.db/wal/shm creation is treated as a warning (the daemon may legitimately
    // create these files; real protection comes from HOME isolation).
    const hubDbEntries = new Set(['hub.db', 'hub.db-wal', 'hub.db-shm']);
    const sensitiveCreated = changes.added.filter((name) => SENSITIVE_FILES.includes(name) || SENSITIVE_DIRS.includes(name));
    if (sensitiveCreated.length) {
      throw new Error(`SAFETY NET VIOLATION: ${currentDir} was modified during test execution! Sensitive entry changed: ${sensitiveCreated[0]}`);
    }
    const hubDbCreated = changes.added.filter((name) => hubDbEntries.has(name));
    if (hubDbCreated.length) {
      console.warn(`SAFETY NET WARNING: ${currentDir} hub.db files appeared: [${hubDbCreated.join(', ')}]`);
    }
    const unexpected = [...changes.added, ...changes.removed].filter((name) => !isIgnoredHubEntry(name) && !hubDbEntries.has(name));
    if (unexpected.length > 0) {
      console.warn(`SAFETY NET WARNING: ${currentDir} high-level entries changed: [${unexpected.join(', ')}]`);
    }

    // Check sensitive files and dirs for content modification
    const currentChecksums = getSensitiveChecksums(currentDir);
    for (const [name, originalChecksum] of snap.sensitiveChecksums) {
      const currentChecksum = currentChecksums.get(name) ?? null;
      if (originalChecksum !== currentChecksum) {
        throw new Error(
          `SAFETY NET VIOLATION: ${currentDir} was modified during test execution! ` +
          `Sensitive entry changed: ${name}`,
        );
      }
    }

    // hub.db content changes are warnings only: the daemon writes to volatile tables
    // (profiles, chat_permissions, projects.settings) during normal operation.
    // Real isolation is enforced by redirecting HOME/AGENTHUB_HOME to a temp directory.
    if (snap.hubDbExists) {
      const dbPath = path.join(currentDir, 'hub.db');
      if (!fs.existsSync(dbPath)) {
        console.warn(`SAFETY NET WARNING: ${currentDir} hub.db was removed`);
      } else {
        const originalDbChecksum = snap.hubDbFileChecksums?.get('hub.db') ?? null;
        const currentDbChecksum = getChecksum(dbPath);
        if (originalDbChecksum !== null && currentDbChecksum !== null && originalDbChecksum !== currentDbChecksum) {
          console.warn(`SAFETY NET WARNING: ${currentDir} hub.db content changed`);
        }

        const currentTables = getHubDbTables(dbPath);
        const snapTableSet = new Set(snap.hubDbTables);
        const currentTableSet = new Set(currentTables);
        const addedTables = currentTables.filter((t) => !snapTableSet.has(t));
        const removedTables = snap.hubDbTables.filter((t) => !currentTableSet.has(t));
        if (addedTables.length || removedTables.length) {
          const parts: string[] = [];
          if (addedTables.length) parts.push(`added: [${addedTables.join(', ')}]`);
          if (removedTables.length) parts.push(`removed: [${removedTables.join(', ')}]`);
          console.warn(`SAFETY NET WARNING: ${currentDir} hub.db schema changed — ${parts.join('; ')}`);
        }
        // Compare per-table row checksums to detect INSERT/UPDATE/DELETE in existing tables.
        const currentChecksums = getHubDbTableChecksums(dbPath);
        const changedTables = snap.hubDbTables.filter(
          (t) => currentChecksums.has(t) && currentChecksums.get(t) !== snap.hubDbTableChecksums.get(t),
        );
        if (changedTables.length) {
          console.warn(`SAFETY NET WARNING: ${currentDir} hub.db rows changed in tables: [${changedTables.join(', ')}]`);
        }
      }
    }

    // hub.db-wal / hub.db-shm changes are warnings: WAL files are managed by SQLite
    // and may appear, disappear, or be checkpointed by the live daemon at any time.
    for (const [sidecar, existed] of [
      ['hub.db-wal', snap.hubDbWalExists],
      ['hub.db-shm', snap.hubDbShmExists],
    ] as const) {
      const sidecarPath = path.join(currentDir, sidecar);
      const nowExists = fs.existsSync(sidecarPath);
      if (existed !== nowExists) {
        console.warn(`SAFETY NET WARNING: ${currentDir} ${sidecar} ${existed ? 'disappeared' : 'appeared'}`);
      } else if (existed && nowExists) {
        const originalSidecarChecksum = snap.hubDbFileChecksums?.get(sidecar) ?? null;
        const currentSidecarChecksum = getChecksum(sidecarPath);
        if (originalSidecarChecksum !== null && currentSidecarChecksum !== null && originalSidecarChecksum !== currentSidecarChecksum) {
          console.warn(`SAFETY NET WARNING: ${currentDir} ${sidecar} content changed`);
        }
      }
    }
  }
}

interface WebSnapshot { path: string; checksum: string | null; }
interface ServiceSnapshot { path: string; exists: boolean; mtime: number | null; checksum: string | null; }

function getSubdirectories(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== '.state')
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

const PROFILE_HASH_CHUNK_SIZE = 65536;
const sharedProfileHashBuf = Buffer.allocUnsafe(PROFILE_HASH_CHUNK_SIZE);
const MAX_FULL_HASH_SIZE = 4 * 1024 * 1024; // 4 MiB

function getProfileFileHash(filePath: string, size: number): string {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const hash = crypto.createHash('sha256');
      if (size <= MAX_FULL_HASH_SIZE) {
        let position = 0;
        while (position < size) {
          const toRead = Math.min(PROFILE_HASH_CHUNK_SIZE, size - position);
          const bytesRead = fs.readSync(fd, sharedProfileHashBuf, 0, toRead, position);
          if (bytesRead <= 0) break;
          hash.update(sharedProfileHashBuf.subarray(0, bytesRead));
          position += bytesRead;
        }
      } else {
        hash.update(`size:${size}`);
        const sampleCount = 16;
        const maxOffset = size - PROFILE_HASH_CHUNK_SIZE;
        for (let i = 0; i < sampleCount; i++) {
          const offset = Math.floor((maxOffset * i) / (sampleCount - 1));
          const bytesRead = fs.readSync(fd, sharedProfileHashBuf, 0, PROFILE_HASH_CHUNK_SIZE, offset);
          if (bytesRead > 0) {
            hash.update(sharedProfileHashBuf.subarray(0, bytesRead));
          }
        }
      }
      return hash.digest('hex');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function getProfileMetadata(dir: string): Map<string, string> {
  const metadata = new Map<string, string>();
  const walk = (current: string, relative: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const rel = relative ? path.join(relative, entry.name) : entry.name;
      const full = path.join(current, entry.name);
      try {
        const stat = fs.lstatSync(full);
        let contentHash = '';
        if (stat.isSymbolicLink()) {
          try {
            contentHash = fs.readlinkSync(full);
          } catch { /* ignore unreadable link */ }
        } else if (stat.isFile()) {
          contentHash = getProfileFileHash(full, stat.size);
        }
        metadata.set(
          rel,
          `${entry.isDirectory() ? 'd' : entry.isSymbolicLink() ? 'l' : 'f'}:${stat.size}:${stat.mode}:${entry.isDirectory() ? '' : stat.mtimeMs}:${contentHash}`,
        );
        if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full, rel);
      } catch { /* entry may disappear while walking */ }
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return metadata;
}

function getAgyProfiles(dir: string): Map<string, Map<string, string>> {
  const profiles = new Map<string, Map<string, string>>();
  for (const name of getSubdirectories(dir)) profiles.set(name, getProfileMetadata(path.join(dir, name)));
  return profiles;
}

export function getAgyHomesSnapshot(dir: string): AgyHomesSnapshot {
  return { dir, subdirs: getSubdirectories(dir), profiles: getAgyProfiles(dir) };
}

export function verifyAgyHomesSafety(snap: AgyHomesSnapshot): void {
  const currentProfiles = getAgyProfiles(snap.dir);
  const removed = snap.subdirs.filter((name) => !currentProfiles.has(name));
  const added = [...currentProfiles.keys()].filter((name) => !snap.profiles.has(name));
  if (added.length) {
    console.warn(`SAFETY NET WARNING: profiles added in ${snap.dir}: [${added.join(', ')}]`);
  }
  if (removed.length) {
    throw new Error(
      `SAFETY NET VIOLATION: profile ${path.join(snap.dir, removed[0])} was removed during test execution!`,
    );
  }

  for (const [name, original] of snap.profiles) {
    const current = currentProfiles.get(name);
    if (!current) {
      throw new Error(
        `SAFETY NET VIOLATION: profile ${path.join(snap.dir, name)} was removed during test execution!`,
      );
    }

    let changed = [...new Set([...original.keys(), ...current.keys()])].filter(
      (file) => original.get(file) !== current.get(file),
    );

    if (changed.length) {
      // Filter out live agent harness runtime paths (system_generated logs, active conversation files, host CLI logs, crashes, MCP schemas)
      // that are written by active agent processes executing concurrently on this system.
      const activeConvId = process.env.ANTIGRAVITY_CONVERSATION_ID;
      changed = changed.filter((file) => {
        const norm = file.split(path.sep).join('/');
        if (norm.includes('/.system_generated/') || norm.endsWith('/.system_generated')) return false;
        if (norm.endsWith('.db-wal') || norm.endsWith('.db-shm')) return false;
        if (activeConvId) {
          if (norm.startsWith(`.gemini/antigravity-cli/brain/${activeConvId}`)) return false;
          if (norm.startsWith(`.gemini/antigravity-cli/conversations/${activeConvId}.db`)) return false;
        }
        if (norm.startsWith('.gemini/antigravity-cli/log/cli-')) return false;
        if (norm === '.gemini/antigravity-cli/cli.log') return false;
        if (norm === '.gemini/antigravity-cli/last_check.timestamp') return false;
        if (norm.startsWith('.gemini/antigravity-cli/updater/')) return false;
        if (norm.startsWith('.gemini/antigravity-cli/crashes/crash_')) return false;
        if (norm.startsWith('.gemini/antigravity-cli/mcp/')) return false;
        if (norm === '.gemini/antigravity-cli/jetbox_summaries_proto.pb') return false;
        if (norm.startsWith('.gemini/antigravity-cli/conversation_summaries.')) return false;
        return true;
      });
    }

    if (changed.length) {
      throw new Error(
        `SAFETY NET VIOLATION: profile ${path.join(snap.dir, name)} changed inside: [${changed.join(', ')}]`,
      );
    }
  }
}


function getServiceSnapshot(filePath: string): ServiceSnapshot {
  if (!fs.existsSync(filePath)) return { path: filePath, exists: false, mtime: null, checksum: null };
  try {
    return { path: filePath, exists: true, mtime: fs.statSync(filePath).mtimeMs, checksum: getChecksum(filePath) };
  } catch {
    return { path: filePath, exists: false, mtime: null, checksum: null };
  }
}

let initialAgyHomes: AgyHomesSnapshot[] = [];

export function getInitialAgyHomes(): AgyHomesSnapshot[] {
  return initialAgyHomes;
}
let initialHubHomes: HubHomeSnapshot[] = [];
let initialWeb: WebSnapshot;
let initialServices: ServiceSnapshot[] = [];
let initialTempDirNames = new Set<string>();
let testTempRoot: string | undefined;
let originalTestEnv: Record<string, string | undefined> = {};

function getAgentHubTempDirNames(): Set<string> {
  try {
    return new Set(fs.readdirSync(os.tmpdir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('agenthub-'))
      .map((entry) => entry.name));
  } catch {
    return new Set();
  }
}

/**
 * Verifies that the test environment is properly isolated from the host's real HOME.
 * Throws a SAFETY NET VIOLATION if HOME or AGENTHUB_HOME points to the real user home
 * or outside the designated temporary root.
 */
export function verifyHomeIsolation(options?: {
  homedir?: string;
  hubHome?: string;
  agyHomes?: string;
  tmpRoot?: string;
  realHome?: string;
}): void {
  const tmpRoot = options?.tmpRoot ?? process.env.AGENTHUB_TEST_TMP_ROOT;
  if (!tmpRoot) {
    throw new Error('SAFETY NET VIOLATION: AGENTHUB_TEST_TMP_ROOT is not set');
  }

  const realHome = path.resolve(options?.realHome ?? os.userInfo().homedir);
  const currentHome = path.resolve(options?.homedir ?? os.homedir());
  const resolvedTmpRoot = path.resolve(tmpRoot);

  const isHomeInsideTmp = currentHome === resolvedTmpRoot || currentHome.startsWith(resolvedTmpRoot + path.sep);
  if (!isHomeInsideTmp || currentHome === realHome) {
    throw new Error(
      `SAFETY NET VIOLATION: HOME points to real home or outside temporary root!\n` +
      `  current: ${currentHome}\n` +
      `  real:    ${realHome}\n` +
      `  tmpRoot: ${resolvedTmpRoot}`,
    );
  }

  const hubHomeVal = options?.hubHome ?? process.env.AGENTHUB_HOME;
  if (hubHomeVal) {
    const currentHubHome = path.resolve(hubHomeVal);
    const realHubHome = path.join(realHome, '.agenthub');
    const isHubHomeInsideTmp = currentHubHome === resolvedTmpRoot || currentHubHome.startsWith(resolvedTmpRoot + path.sep);
    if (!isHubHomeInsideTmp || currentHubHome === realHubHome) {
      throw new Error(
        `SAFETY NET VIOLATION: AGENTHUB_HOME points to real hub home or outside temporary root!\n` +
        `  current: ${currentHubHome}\n` +
        `  real:    ${realHubHome}\n` +
        `  tmpRoot: ${resolvedTmpRoot}`,
      );
    }
  }

  const agyHomesVal = options?.agyHomes ?? process.env.AGENTHUB_AGY_HOMES;
  if (agyHomesVal) {
    const currentAgyHomes = path.resolve(agyHomesVal);
    const realAgyHomes = path.join(realHome, '.agy-homes');
    const isAgyHomesInsideTmp = currentAgyHomes === resolvedTmpRoot || currentAgyHomes.startsWith(resolvedTmpRoot + path.sep);
    if (!isAgyHomesInsideTmp || currentAgyHomes === realAgyHomes) {
      throw new Error(
        `SAFETY NET VIOLATION: AGENTHUB_AGY_HOMES points to real agy homes or outside temporary root!\n` +
        `  current: ${currentAgyHomes}\n` +
        `  real:    ${realAgyHomes}\n` +
        `  tmpRoot: ${resolvedTmpRoot}`,
      );
    }
  }
}

export function setup({ provide }: { provide: (key: string, value: string) => void }) {
  initialTempDirNames = getAgentHubTempDirNames();
  const realHome = os.userInfo().homedir;
  testTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-test-run-'));
  const safeHome = path.join(testTempRoot, 'home');
  fs.mkdirSync(safeHome, { recursive: true });
  originalTestEnv = Object.fromEntries(['HOME', 'AGENTHUB_HOME', 'AGENTHUB_AGY_HOMES', 'XDG_CONFIG_HOME', 'TMPDIR'].map((key) => [key, process.env[key]]));
  process.env.HOME = safeHome;
  process.env.AGENTHUB_HOME = path.join(safeHome, '.agenthub');
  process.env.AGENTHUB_AGY_HOMES = path.join(safeHome, '.agy-homes');
  process.env.XDG_CONFIG_HOME = path.join(safeHome, 'config');
  process.env.AGENTHUB_TEST_TMP_ROOT = testTempRoot;
  process.env.TMPDIR = testTempRoot;
  provide('agenthubTestTmpRoot', testTempRoot);
  verifyHomeIsolation();
  initialServices = [
    path.join(realHome, '.config', 'systemd', 'user', 'agenthub.service'),
    path.join(realHome, 'Library', 'LaunchAgents', 'dev.agenthub.plist'),
  ].map(getServiceSnapshot);

  initialAgyHomes = [path.join(realHome, '.agy-homes')].map(getAgyHomesSnapshot);

  initialHubHomes = [realHome].map((home) => {
    const dir = path.join(home, '.agenthub');
    return getHubSnapshot(dir);
  });
  const webPath = path.resolve(__dirname, '..', 'dist', 'web', 'index.html');
  initialWeb = { path: webPath, checksum: getChecksum(webPath) };

  return () => {
    verifyHomeIsolation();
    if (testTempRoot) {
      try { fs.rmSync(testTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    delete process.env.AGENTHUB_TEST_TMP_ROOT;
    for (const [key, value] of Object.entries(originalTestEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    const remainingNewTempDirs = [...getAgentHubTempDirNames()]
      .filter((name) => !initialTempDirNames.has(name));
    const leakedTempDirs = remainingNewTempDirs.length;
    if (leakedTempDirs > 5) {
      const prefixes = new Set(remainingNewTempDirs.map((name) => name.replace(/[^-]+$/, '')));
      const message = `TEMP LEAK WARNING: ${leakedTempDirs} agenthub-* directories remain after tests; prefixes: ${[...prefixes].join(', ')}`;
      console.warn(message);
      if (process.env.AGENTHUB_TEST_TMP_FAIL === '1') throw new Error(message);
    }
    // Teardown safety checks
    for (const snap of initialAgyHomes) {
      verifyAgyHomesSafety(snap);
    }

    for (const snap of initialHubHomes) {
      verifyHubHomeSafety(snap);
    }

    const currentChecksum = getChecksum(initialWeb.path);
    if (currentChecksum !== initialWeb.checksum) {
      throw new Error(`SAFETY NET VIOLATION: ${initialWeb.path} checksum changed during test execution!`);
    }

    for (const snap of initialServices) {
      const current = getServiceSnapshot(snap.path);
      if (snap.exists !== current.exists || snap.mtime !== current.mtime || snap.checksum !== current.checksum) {
        throw new Error(
          `SAFETY NET VIOLATION: service file changed during test execution: ${snap.path}\n` +
          `Before: exists=${snap.exists}, mtime=${snap.mtime}, sha256=${snap.checksum}\n` +
          `After:  exists=${current.exists}, mtime=${current.mtime}, sha256=${current.checksum}`,
        );
      }
    }
  };
}
