import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import {
  isIgnoredHubEntry,
  findUnexpectedHubEntries,
  getHubSnapshot,
  verifyHubHomeSafety,
  findHubEntryChanges,
  getAgyHomesSnapshot,
  verifyAgyHomesSafety,
  verifyHomeIsolation,
  getInitialAgyHomes,
  setup,
  isIgnoredProfileEntry,
} from './safety-check';

describe('safety-check hub home comparison', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-safety-test-'));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses a temporary home and hub home during tests', () => {
    const tmpRoot = process.env.AGENTHUB_TEST_TMP_ROOT;
    expect(tmpRoot).toBeTruthy();
    const realHome = os.userInfo().homedir;

    // Isolation check passes in current test environment
    expect(() => verifyHomeIsolation()).not.toThrow();

    // os.homedir() must equal the redirected HOME env var
    expect(os.homedir()).toBe(process.env.HOME);
    // The redirected HOME must live inside the test temp root (not the real home)
    expect(os.homedir()).toContain(tmpRoot!);
    expect(os.homedir()).not.toBe(realHome);
    expect(process.env.AGENTHUB_HOME).toContain(tmpRoot!);
    expect(process.env.AGENTHUB_HOME).not.toBe(path.join(realHome, '.agenthub'));
    expect(process.env.AGENTHUB_AGY_HOMES).toContain(tmpRoot!);
    expect(process.env.AGENTHUB_AGY_HOMES).not.toBe(path.join(realHome, '.agy-homes'));
  });

  it('fails if HOME or hub home in test points to real home directory', () => {
    const realHome = os.userInfo().homedir;
    const tmpRoot = process.env.AGENTHUB_TEST_TMP_ROOT!;
    const safeHome = path.join(tmpRoot, 'safe-home');
    const safeHubHome = path.join(safeHome, '.agenthub');
    const safeAgyHomes = path.join(safeHome, '.agy-homes');

    // Regression: os.homedir() / HOME points to the real home directory
    expect(() =>
      verifyHomeIsolation({
        homedir: realHome,
        hubHome: safeHubHome,
        agyHomes: safeAgyHomes,
        tmpRoot,
        realHome,
      }),
    ).toThrow(/SAFETY NET VIOLATION: HOME points to real home/);

    // Regression: HOME is outside the temporary root
    expect(() =>
      verifyHomeIsolation({
        homedir: '/var/unisolated-home',
        hubHome: safeHubHome,
        agyHomes: safeAgyHomes,
        tmpRoot,
        realHome,
      }),
    ).toThrow(/SAFETY NET VIOLATION: HOME points to real home or outside temporary root/);

    // Regression: AGENTHUB_HOME points to the real hub home
    expect(() =>
      verifyHomeIsolation({
        homedir: safeHome,
        hubHome: path.join(realHome, '.agenthub'),
        agyHomes: safeAgyHomes,
        tmpRoot,
        realHome,
      }),
    ).toThrow(/SAFETY NET VIOLATION: AGENTHUB_HOME points to real hub home/);

    // Regression: AGENTHUB_HOME is outside the temporary root
    expect(() =>
      verifyHomeIsolation({
        homedir: safeHome,
        hubHome: '/var/unisolated-hub',
        agyHomes: safeAgyHomes,
        tmpRoot,
        realHome,
      }),
    ).toThrow(/SAFETY NET VIOLATION: AGENTHUB_HOME points to real hub home or outside temporary root/);

    // Regression: AGENTHUB_AGY_HOMES points to real agy homes
    expect(() =>
      verifyHomeIsolation({
        homedir: safeHome,
        hubHome: safeHubHome,
        agyHomes: path.join(realHome, '.agy-homes'),
        tmpRoot,
        realHome,
      }),
    ).toThrow(/SAFETY NET VIOLATION: AGENTHUB_AGY_HOMES points to real agy homes/);

    // AGENTHUB_HOME unset is treated as valid (falls back to safe $HOME/.agenthub)
    expect(() =>
      verifyHomeIsolation({
        homedir: safeHome,
        hubHome: undefined,
        agyHomes: safeAgyHomes,
        tmpRoot,
        realHome,
      }),
    ).not.toThrow();

    // Regression: AGENTHUB_TEST_TMP_ROOT is missing
    expect(() =>
      verifyHomeIsolation({
        homedir: safeHome,
        hubHome: safeHubHome,
        tmpRoot: '',
        realHome,
      }),
    ).toThrow(/SAFETY NET VIOLATION: AGENTHUB_TEST_TMP_ROOT is not set/);
  });

  it('correctly classifies ignored hub entries', () => {
    // web-staging-* / web-previous-*
    expect(isIgnoredHubEntry('web-staging-abc')).toBe(true);
    expect(isIgnoredHubEntry('web-staging-df7pHi')).toBe(true);
    expect(isIgnoredHubEntry('web-previous-1234-5678')).toBe(true);

    // Deploy runtime files and web directory
    expect(isIgnoredHubEntry('web')).toBe(true);
    expect(isIgnoredHubEntry('deploy-restart.json')).toBe(true);
    expect(isIgnoredHubEntry('deploy-push-state.json')).toBe(true);

    // Daemon runtime directories
    expect(isIgnoredHubEntry('reports')).toBe(true);
    expect(isIgnoredHubEntry('tracker')).toBe(true);
    expect(isIgnoredHubEntry('logs')).toBe(true);

    // Sensitive entries must NEVER be ignored
    expect(isIgnoredHubEntry('config.json')).toBe(false);
    expect(isIgnoredHubEntry('token')).toBe(false);
    expect(isIgnoredHubEntry('hub.db')).toBe(false);
    expect(isIgnoredHubEntry('hub.db-wal')).toBe(false);
    expect(isIgnoredHubEntry('hub.db-shm')).toBe(false);
    expect(isIgnoredHubEntry('secrets')).toBe(false);
    expect(isIgnoredHubEntry('profiles')).toBe(false);

    // Entries outside minimal allowlist must NOT be ignored
    expect(isIgnoredHubEntry('unknown.txt')).toBe(false);
    expect(isIgnoredHubEntry('deploy-pending-state.json')).toBe(false);
    expect(isIgnoredHubEntry('chat-mcp.json')).toBe(false);
    expect(isIgnoredHubEntry('unexpected-dir')).toBe(false);
    expect(isIgnoredHubEntry('web-other')).toBe(false);
    expect(isIgnoredHubEntry('daemon.log')).toBe(false);
    expect(isIgnoredHubEntry('foo.tmp')).toBe(false);
    expect(isIgnoredHubEntry('foo')).toBe(false);
  });

  it('filters out ignored entries and detects unexpected additions', () => {
    const before = ['web'];
    const after = [
      'web',
      'web-staging-test',
      'deploy-restart.json',
      'reports',
      'tracker',
      'logs',
      'hub.db-wal',
      'unrecognized-file.txt',
      'foo',
    ];
    // hub.db-wal is NOT ignored (sensitive), so it shows as unexpected along with foo and unrecognized-file.txt
    expect(findUnexpectedHubEntries(before, after)).toEqual(['hub.db-wal', 'unrecognized-file.txt', 'foo']);
  });

  it('only warns when a high-level entry has an unexpected name', () => {
    fs.mkdirSync(path.join(tempDir, 'web'));
    const snap = getHubSnapshot(tempDir);

    fs.writeFileSync(path.join(tempDir, 'suspicious-file.txt'), 'content');

    expect(() => verifyHubHomeSafety(snap)).not.toThrow();
  });

  it('does not report violation when allowlisted runtime entries are added', () => {
    const snap = getHubSnapshot(tempDir);

    fs.writeFileSync(path.join(tempDir, 'deploy-push-state.json'), '{}');
    fs.writeFileSync(path.join(tempDir, 'deploy-restart.json'), '{}');
    fs.mkdirSync(path.join(tempDir, 'web-staging-abc'));
    fs.mkdirSync(path.join(tempDir, 'web-previous-12345'));
    fs.mkdirSync(path.join(tempDir, 'reports'));
    fs.mkdirSync(path.join(tempDir, 'tracker'));
    fs.mkdirSync(path.join(tempDir, 'logs'));

    expect(() => verifyHubHomeSafety(snap)).not.toThrow();
  });

  it('allows web-staging-abc additions and warns for unexpected directories', () => {
    const snap = getHubSnapshot(tempDir);

    fs.mkdirSync(path.join(tempDir, 'web-staging-abc'));
    fs.mkdirSync(path.join(tempDir, 'web-previous-9999'));
    expect(() => verifyHubHomeSafety(snap)).not.toThrow();

    fs.mkdirSync(path.join(tempDir, 'unexpected-dir'));
    expect(() => verifyHubHomeSafety(snap)).not.toThrow();
  });

  it('reports added and removed high-level entries without inspecting their contents', () => {
    expect(findHubEntryChanges(['a', 'b'], ['b', 'c'])).toEqual({ added: ['c'], removed: ['a'] });
  });

  it('snapshots real agy homes in setup and verifies them during teardown', () => {
    const teardown = setup({ provide: () => {} });
    try {
      const snaps = getInitialAgyHomes();
      expect(snaps.length).toBeGreaterThan(0);
      const realHome = os.userInfo().homedir;
      expect(snaps[0].dir).toBe(path.join(realHome, '.agy-homes'));
      expect(snaps[0].profiles).toBeInstanceOf(Map);
    } finally {
      expect(() => teardown()).not.toThrow();
    }
  });

  it('warns when a whole existing profile is removed but fails when its file changes', () => {
    const agyHomes = path.join(tempDir, 'agy-homes');
    fs.mkdirSync(path.join(agyHomes, 'old'), { recursive: true });
    fs.writeFileSync(path.join(agyHomes, 'old', 'metadata.json'), '{}');
    const profile = getAgyHomesSnapshot(agyHomes);
    fs.rmSync(path.join(agyHomes, 'old'), { recursive: true });
    expect(() => verifyAgyHomesSafety(profile)).not.toThrow();
    fs.mkdirSync(path.join(agyHomes, 'old'), { recursive: true });
    fs.writeFileSync(path.join(agyHomes, 'old', 'metadata.json'), '{}');
    fs.writeFileSync(path.join(agyHomes, 'old', 'changed.txt'), 'changed');
    expect(() => verifyAgyHomesSafety(profile)).toThrow(/profile .* changed inside: \[changed\.txt\]/);
  });

  it('fails when an existing file inside a profile is modified', () => {
    const agyHomes = path.join(tempDir, 'agy-homes');
    fs.mkdirSync(path.join(agyHomes, 'prof1'), { recursive: true });
    fs.writeFileSync(path.join(agyHomes, 'prof1', 'config.json'), '{"key":"original"}');
    const snap = getAgyHomesSnapshot(agyHomes);

    fs.writeFileSync(path.join(agyHomes, 'prof1', 'config.json'), '{"key":"modified-value-different-length"}');
    expect(() => verifyAgyHomesSafety(snap)).toThrow(/profile .* changed inside: \[config\.json\]/);
  });

  it('fails when a file inside an existing profile is deleted', () => {
    const agyHomes = path.join(tempDir, 'agy-homes');
    fs.mkdirSync(path.join(agyHomes, 'prof2'), { recursive: true });
    fs.writeFileSync(path.join(agyHomes, 'prof2', 'token.json'), '{"token":"123"}');
    const snap = getAgyHomesSnapshot(agyHomes);

    fs.rmSync(path.join(agyHomes, 'prof2', 'token.json'));
    expect(() => verifyAgyHomesSafety(snap)).toThrow(/profile .* changed inside: \[token\.json\]/);
  });

  it('fails when a nested file in an existing profile subdirectory is modified', () => {
    const agyHomes = path.join(tempDir, 'agy-homes');
    const subDir = path.join(agyHomes, 'prof3', 'nested', 'deep');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'subfile.txt'), 'original');
    const snap = getAgyHomesSnapshot(agyHomes);

    fs.writeFileSync(path.join(subDir, 'subfile.txt'), 'modified-different-length');
    expect(() => verifyAgyHomesSafety(snap)).toThrow(/profile .* changed inside/);
  });

  it('fails when a nested file is added to an existing profile subdirectory', () => {
    const agyHomes = path.join(tempDir, 'agy-homes');
    const subDir = path.join(agyHomes, 'prof4', 'nested', 'deep');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'subfile.txt'), 'original');
    const snap = getAgyHomesSnapshot(agyHomes);

    fs.writeFileSync(path.join(subDir, 'another.txt'), 'new');
    expect(() => verifyAgyHomesSafety(snap)).toThrow(/profile .* changed inside/);
  });

  it('excludes .state directory from profiles list', () => {
    const agyHomes = path.join(tempDir, 'agy-homes');
    fs.mkdirSync(path.join(agyHomes, '.state'), { recursive: true });
    fs.writeFileSync(path.join(agyHomes, '.state', 'g1.lock'), '');
    fs.mkdirSync(path.join(agyHomes, 'worker-profile'), { recursive: true });
    fs.writeFileSync(path.join(agyHomes, 'worker-profile', 'token'), 'secret');

    const snap = getAgyHomesSnapshot(agyHomes);
    expect(snap.subdirs).not.toContain('.state');
    expect(snap.profiles.has('.state')).toBe(false);
    expect(snap.profiles.has('worker-profile')).toBe(true);
  });

  it('correctly classifies ignored profile runtime entries', () => {
    // Runtime directories and files produced by live agent sessions
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/brain/abc/step.txt')).toBe(true);
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/conversations/xyz.db')).toBe(true);
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/log/cli-123.log')).toBe(true);
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/conversation_summaries.db')).toBe(true);
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/crashes/dump.txt')).toBe(true);
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/presence/online')).toBe(true);
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/cli.log')).toBe(true);
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/jetbox_summaries_proto.pb')).toBe(true);

    // Protected entries must NEVER be ignored
    expect(isIgnoredProfileEntry('.gemini/antigravity-cli/antigravity-oauth-token')).toBe(false);
    expect(isIgnoredProfileEntry('.gemini/config')).toBe(false);
    expect(isIgnoredProfileEntry('metadata.json')).toBe(false);
    expect(isIgnoredProfileEntry('config.json')).toBe(false);
    expect(isIgnoredProfileEntry('token')).toBe(false);
    expect(isIgnoredProfileEntry('.bashrc')).toBe(false);
  });

  it('reports violation when sensitive files are created during test', () => {
    // config.json, token, secrets, profiles → still VIOLATION
    for (const name of ['config.json', 'token', 'secrets', 'profiles']) {
      const snap = getHubSnapshot(tempDir);
      if (name === 'secrets' || name === 'profiles') {
        fs.mkdirSync(path.join(tempDir, name));
      } else {
        fs.writeFileSync(path.join(tempDir, name), '{}');
      }
      expect(() => verifyHubHomeSafety(snap)).toThrow(/SAFETY NET VIOLATION/);
      fs.rmSync(path.join(tempDir, name), { recursive: true, force: true });
    }

    // hub.db, hub.db-wal, hub.db-shm → warn only, no violation
    for (const name of ['hub.db', 'hub.db-wal', 'hub.db-shm']) {
      const snap = getHubSnapshot(tempDir);
      fs.writeFileSync(path.join(tempDir, name), '{}');
      expect(() => verifyHubHomeSafety(snap)).not.toThrow();
      fs.rmSync(path.join(tempDir, name), { recursive: true, force: true });
    }
  });

  it('reports violation when existing sensitive files are modified during test', () => {
    // Set up all sensitive files and dirs with original content
    const originals: [string, string][] = [
      ['config.json', '{"original":true}'], ['token', 'original-token'],
    ];
    for (const [name, content] of originals) fs.writeFileSync(path.join(tempDir, name), content);
    fs.mkdirSync(path.join(tempDir, 'secrets'));
    fs.writeFileSync(path.join(tempDir, 'secrets', 'key.pem'), 'original');
    fs.mkdirSync(path.join(tempDir, 'profiles'));
    fs.writeFileSync(path.join(tempDir, 'profiles', 'default.json'), '{}');
    const snap = getHubSnapshot(tempDir);

    // Modify each sensitive file and verify detection, then restore
    for (const [name, content] of originals) {
      fs.writeFileSync(path.join(tempDir, name), 'MODIFIED');
      expect(() => verifyHubHomeSafety(snap)).toThrow(new RegExp(`Sensitive entry changed: ${name.replace(/\./g, '\\.')}`));
      fs.writeFileSync(path.join(tempDir, name), content);
    }
    // Modify sensitive directories
    fs.writeFileSync(path.join(tempDir, 'secrets', 'key.pem'), 'modified');
    expect(() => verifyHubHomeSafety(snap)).toThrow(/Sensitive entry changed: secrets/);
    fs.writeFileSync(path.join(tempDir, 'secrets', 'key.pem'), 'original');
    fs.writeFileSync(path.join(tempDir, 'profiles', 'default.json'), '{"changed":true}');
    expect(() => verifyHubHomeSafety(snap)).toThrow(/Sensitive entry changed: profiles/);
  });

  it('warns (does not fail) and reports table names without logging row contents when hub.db rows are modified', () => {
    const dbPath = path.join(tempDir, 'hub.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT)');
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, type TEXT, secret_data TEXT)');
    db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('proj1', 'Project 1');
    db.prepare('INSERT INTO events (type, secret_data) VALUES (?, ?)').run('heartbeat', 'sensitive-content-1');
    db.close();

    const snap = getHubSnapshot(tempDir);

    const db2 = new Database(dbPath);
    // INSERT into events
    db2.prepare('INSERT INTO events (type, secret_data) VALUES (?, ?)').run('heartbeat2', 'sensitive-content-2');
    // UPDATE in projects
    db2.prepare('UPDATE projects SET name = ? WHERE id = ?').run('Project Updated', 'proj1');
    db2.close();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => verifyHubHomeSafety(snap)).not.toThrow();
      const warnMessages = warnSpy.mock.calls.map((args) => args.join(' '));
      // Must warn with the names of the modified tables
      expect(warnMessages.some((msg) => msg.includes('events'))).toBe(true);
      expect(warnMessages.some((msg) => msg.includes('projects'))).toBe(true);
      // Must NOT print sensitive row content
      expect(warnMessages.some((msg) => msg.includes('sensitive-content'))).toBe(false);
      expect(warnMessages.some((msg) => msg.includes('Project Updated'))).toBe(false);
      expect(warnMessages.some((msg) => msg.includes('heartbeat2'))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('warns (does not fail) and reports table name when rows are deleted in hub.db', () => {
    const dbPath = path.join(tempDir, 'hub.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, token TEXT)');
    db.prepare('INSERT INTO profiles (id, token) VALUES (?, ?)').run('p1', 'token-val-1');
    db.prepare('INSERT INTO profiles (id, token) VALUES (?, ?)').run('p2', 'token-val-2');
    db.close();

    const snap = getHubSnapshot(tempDir);

    const db2 = new Database(dbPath);
    db2.prepare('DELETE FROM profiles WHERE id = ?').run('p2');
    db2.close();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => verifyHubHomeSafety(snap)).not.toThrow();
      const warnMessages = warnSpy.mock.calls.map((args) => args.join(' '));
      expect(warnMessages.some((msg) => msg.includes('profiles'))).toBe(true);
      expect(warnMessages.some((msg) => msg.includes('token-val-2'))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('warns (does not fail) when existing hub.db is removed during test', () => {
    const dbPath = path.join(tempDir, 'hub.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY)');
    db.close();

    const snap = getHubSnapshot(tempDir);
    fs.rmSync(dbPath);

    // hub.db disappearing → warn only, never throw
    expect(() => verifyHubHomeSafety(snap)).not.toThrow();
  });

  it('warns (does not fail) when existing hub.db-wal is removed during test', () => {
    const walPath = path.join(tempDir, 'hub.db-wal');
    fs.writeFileSync(walPath, 'wal-content');

    const snap = getHubSnapshot(tempDir);
    fs.rmSync(walPath);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // hub.db-wal disappearing → warn only (SQLite manages WAL files; daemon may checkpoint)
      expect(() => verifyHubHomeSafety(snap)).not.toThrow();
      const warnMessages = warnSpy.mock.calls.map((args) => args.join(' '));
      expect(warnMessages.some((msg) => msg.includes('hub.db-wal'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('warns (does not fail) and reports file name when existing hub.db-wal content is modified during test', () => {
    const walPath = path.join(tempDir, 'hub.db-wal');
    fs.writeFileSync(walPath, 'wal-content-original');

    const snap = getHubSnapshot(tempDir);
    fs.writeFileSync(walPath, 'wal-content-modified');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => verifyHubHomeSafety(snap)).not.toThrow();
      const warnMessages = warnSpy.mock.calls.map((args) => args.join(' '));
      expect(warnMessages.some((msg) => msg.includes('hub.db-wal') && msg.includes('content changed'))).toBe(true);
      expect(warnMessages.some((msg) => msg.includes('wal-content'))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('warns (does not fail) when existing hub.db-shm is removed during test', () => {
    const shmPath = path.join(tempDir, 'hub.db-shm');
    fs.writeFileSync(shmPath, 'shm-content');

    const snap = getHubSnapshot(tempDir);
    fs.rmSync(shmPath);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // hub.db-shm disappearing → warn only (SQLite manages SHM files; daemon may checkpoint)
      expect(() => verifyHubHomeSafety(snap)).not.toThrow();
      const warnMessages = warnSpy.mock.calls.map((args) => args.join(' '));
      expect(warnMessages.some((msg) => msg.includes('hub.db-shm'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('warns (does not fail) and reports file name when existing hub.db-shm content is modified during test', () => {
    const shmPath = path.join(tempDir, 'hub.db-shm');
    fs.writeFileSync(shmPath, 'shm-content-original');

    const snap = getHubSnapshot(tempDir);
    fs.writeFileSync(shmPath, 'shm-content-modified');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => verifyHubHomeSafety(snap)).not.toThrow();
      const warnMessages = warnSpy.mock.calls.map((args) => args.join(' '));
      expect(warnMessages.some((msg) => msg.includes('hub.db-shm') && msg.includes('content changed'))).toBe(true);
      expect(warnMessages.some((msg) => msg.includes('shm-content'))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('warns (does not fail) and reports file name when hub.db is modified at byte level without table row changes', () => {
    const dbPath = path.join(tempDir, 'hub.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE dummy (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO dummy (name) VALUES (?)').run('unchanged-row');
    db.close();

    const snap = getHubSnapshot(tempDir);

    // Change SQLite user_version pragma: header bytes change, but schema and row data are unchanged
    const db2 = new Database(dbPath);
    db2.pragma('user_version = 42');
    db2.close();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => verifyHubHomeSafety(snap)).not.toThrow();
      const warnMessages = warnSpy.mock.calls.map((args) => args.join(' '));
      expect(warnMessages.some((msg) => msg.includes('hub.db') && msg.includes('content changed'))).toBe(true);
      // No table rows changed, so table-row warning should not be emitted
      expect(warnMessages.some((msg) => msg.includes('hub.db rows changed in tables'))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('does not report violation when only directory mtime changes', () => {
    fs.writeFileSync(path.join(tempDir, 'deploy-restart.json'), 'initial');
    const snap = getHubSnapshot(tempDir);

    // Explicitly modify the directory mtime
    const past = new Date(Date.now() - 100000);
    fs.utimesSync(tempDir, past, past);

    expect(() => verifyHubHomeSafety(snap)).not.toThrow();
  });

  it('reports violation when hub directory was created during test execution', () => {
    const nonExistent = path.join(tempDir, 'new-hub-dir');
    const snap = getHubSnapshot(nonExistent);
    expect(snap.exists).toBe(false);

    fs.mkdirSync(nonExistent);

    expect(() => verifyHubHomeSafety(snap)).toThrow(
      /SAFETY NET VIOLATION:.*was created during test execution/,
    );
  });
});
