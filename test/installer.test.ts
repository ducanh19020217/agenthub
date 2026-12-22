import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync, spawnSync } from 'node:child_process';
import {
  cmdVersion,
  cmdUpdate,
  compareSemver,
  findProjectRoot,
} from '../src/cli.js';
import { loadConfig } from '../src/config.js';

describe('AgentHub Installer & Update System', () => {
  let tmpDir: string;
  let tmpHome: string;
  let tmpApp: string;
  let tmpLinkDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-installer-test-'));
    tmpHome = path.join(tmpDir, 'home');
    tmpApp = path.join(tmpDir, 'app');
    tmpLinkDir = path.join(tmpHome, '.local', 'bin');

    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(tmpApp, { recursive: true });
    fs.mkdirSync(tmpLinkDir, { recursive: true });

    process.env.AGENTHUB_HOME = path.join(tmpHome, '.agenthub');
    process.env.AGENTHUB_AGY_HOMES = path.join(tmpHome, '.agy-homes');
  });

  afterEach(() => {
    delete process.env.AGENTHUB_HOME;
    delete process.env.AGENTHUB_AGY_HOMES;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  // =========================================================================
  // 1. Semantic Version Comparison
  // =========================================================================
  describe('compareSemver', () => {
    it('compares semver strings accurately', () => {
      expect(compareSemver('v0.2.0', '0.1.0')).toBe(1);
      expect(compareSemver('0.1.0', 'v0.2.0')).toBe(-1);
      expect(compareSemver('0.1.0', '0.1.0')).toBe(0);
      expect(compareSemver('v1.0.0', '0.9.9')).toBe(1);
      expect(compareSemver('0.1.1', '0.1.0')).toBe(1);
      expect(compareSemver('0.1.0', '0.1.1')).toBe(-1);
    });
  });

  // =========================================================================
  // 2. scripts/install.sh POSIX compliance and execution
  // =========================================================================
  describe('scripts/install.sh', () => {
    const installScript = path.resolve(findProjectRoot(), 'scripts', 'install.sh');

    it('validates POSIX syntax with sh -n and shellcheck (if available)', () => {
      // POSIX syntax check using sh
      const syntaxCheck = spawnSync('sh', ['-n', installScript], { encoding: 'utf-8' });
      expect(syntaxCheck.status).toBe(0);

      // Check with shellcheck if installed
      const hasShellcheck = spawnSync('which', ['shellcheck'], { encoding: 'utf-8' }).status === 0;
      if (hasShellcheck) {
        const scResult = spawnSync('shellcheck', [installScript], { encoding: 'utf-8' });
        expect(scResult.status).toBe(0);
      }
    });

    it('prints help message with --help and exits 0', () => {
      const res = spawnSync('sh', [installScript, '--help'], { encoding: 'utf-8' });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('AgentHub Installer');
      expect(res.stdout).toContain('--uninstall');
      expect(res.stdout).toContain('--purge');
    });

    it('--uninstall removes service, symlink, and app dir without deleting user data', () => {
      const dataDir = path.join(tmpHome, '.agenthub');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'hub.db'), 'dummy-db-content');

      // Create dummy app dir
      fs.writeFileSync(path.join(tmpApp, 'dummy.txt'), 'app content');

      // Create dummy symlink
      const linkFile = path.join(tmpLinkDir, 'agenthub');
      fs.writeFileSync(linkFile, 'dummy-wrapper');

      // Create dummy service file
      const serviceDir = path.join(tmpHome, '.config', 'systemd', 'user');
      fs.mkdirSync(serviceDir, { recursive: true });
      const serviceFile = path.join(serviceDir, 'agenthub.service');
      fs.writeFileSync(serviceFile, 'dummy-service');

      const res = spawnSync('sh', [installScript, '--uninstall'], {
        env: {
          ...process.env,
          HOME: tmpHome,
          AGENTHUB_DIR: tmpApp,
          AGENTHUB_HOME: dataDir,
          AGENTHUB_LINK_DIR: tmpLinkDir,
        },
        encoding: 'utf-8',
      });

      expect(res.status).toBe(0);
      expect(fs.existsSync(linkFile)).toBe(false);
      expect(fs.existsSync(tmpApp)).toBe(false);
      expect(fs.existsSync(serviceFile)).toBe(false);

      // User data MUST be preserved
      expect(fs.existsSync(dataDir)).toBe(true);
      expect(fs.existsSync(path.join(dataDir, 'hub.db'))).toBe(true);
    });

    it('--uninstall --purge removes user data when user confirms', () => {
      const dataDir = path.join(tmpHome, '.agenthub');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'hub.db'), 'dummy-db-content');

      const res = spawnSync('sh', [installScript, '--uninstall', '--purge'], {
        input: 'yes\n',
        env: {
          ...process.env,
          HOME: tmpHome,
          AGENTHUB_DIR: tmpApp,
          AGENTHUB_HOME: dataDir,
          AGENTHUB_LINK_DIR: tmpLinkDir,
        },
        encoding: 'utf-8',
      });

      expect(res.status).toBe(0);
      expect(fs.existsSync(dataDir)).toBe(false);
    });
  });

  // =========================================================================
  // 3. agenthub version
  // =========================================================================
  describe('cmdVersion', () => {
    it('returns current version when called without --check', async () => {
      const config = loadConfig();
      const logs: string[] = [];
      const res = await cmdVersion(config, [], {
        log: (msg) => logs.push(msg),
      });

      expect(res.version).toBe('0.1.0');
      expect(res.checked).toBe(false);
      expect(logs).toContain('AgentHub v0.1.0');
    });

    it('respects updates.check=false configuration', async () => {
      const config = loadConfig();
      config.updates.check = false;

      const logs: string[] = [];
      const fetchMock = vi.fn();

      const res = await cmdVersion(config, ['--check'], {
        fetch: fetchMock as unknown as typeof fetch,
        log: (msg) => logs.push(msg),
      });

      expect(res.disabled).toBe(true);
      expect(res.checked).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(logs.some((l) => l.includes('updates.check=false'))).toBe(true);
    });

    it('detects a newer version available on GitHub', async () => {
      const config = loadConfig();
      config.updates.check = true;

      const logs: string[] = [];
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ tag_name: 'v0.2.0' }),
      });

      const res = await cmdVersion(config, ['--check'], {
        fetch: mockFetch as unknown as typeof fetch,
        log: (msg) => logs.push(msg),
      });

      expect(res.checked).toBe(true);
      expect(res.upToDate).toBe(false);
      expect(res.latest).toBe('0.2.0');
      expect(logs.some((l) => l.includes('Có bản cập nhật mới'))).toBe(true);
    });

    it('detects when local is already the latest version', async () => {
      const config = loadConfig();
      config.updates.check = true;

      const logs: string[] = [];
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ tag_name: 'v0.1.0' }),
      });

      const res = await cmdVersion(config, ['--check'], {
        fetch: mockFetch as unknown as typeof fetch,
        log: (msg) => logs.push(msg),
      });

      expect(res.checked).toBe(true);
      expect(res.upToDate).toBe(true);
      expect(res.latest).toBe('0.1.0');
      expect(logs.some((l) => l.includes('mới nhất'))).toBe(true);
    });

    it('handles network / HTTP errors gracefully', async () => {
      const config = loadConfig();
      config.updates.check = true;

      const logs: string[] = [];
      const mockFetch = vi.fn().mockRejectedValue(new Error('Network offline'));

      const res = await cmdVersion(config, ['--check'], {
        fetch: mockFetch as unknown as typeof fetch,
        log: (msg) => logs.push(msg),
      });

      expect(res.checked).toBe(false);
      expect(res.error).toContain('Network offline');
      expect(logs.some((l) => l.includes('Không thể kiểm tra'))).toBe(true);
    });
  });

  // =========================================================================
  // 4. agenthub update
  // =========================================================================
  describe('cmdUpdate', () => {
    it('throws error when projectRoot is not a git repository', async () => {
      const config = loadConfig();
      const nonGitDir = path.join(tmpDir, 'empty');
      fs.mkdirSync(nonGitDir, { recursive: true });

      await expect(
        cmdUpdate(config, [], { projectRoot: nonGitDir }),
      ).rejects.toThrow('Không tìm thấy git repository');
    });

    it('throws error when working directory has uncommitted changes', async () => {
      const config = loadConfig();
      const mockExec = vi.fn((cmd: string, args: string[]) => {
        if (cmd === 'git' && args[0] === 'status') {
          return { stdout: ' M package.json\n', status: 0 };
        }
        return { stdout: '', status: 0 };
      });

      const fakeGitDir = path.join(tmpDir, 'fake-git');
      fs.mkdirSync(path.join(fakeGitDir, '.git'), { recursive: true });

      await expect(
        cmdUpdate(config, [], {
          projectRoot: fakeGitDir,
          exec: mockExec,
        }),
      ).rejects.toThrow('Có thay đổi chưa commit');
    });

    it('fetches tags, checkouts latest tag, rebuilds, and restarts service', async () => {
      const config = loadConfig();
      const executedCommands: { cmd: string; args: string[] }[] = [];
      let serviceRestarted = false;

      const fakeGitDir = path.join(tmpDir, 'fake-git-repo');
      fs.mkdirSync(path.join(fakeGitDir, '.git'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeGitDir, 'package.json'),
        JSON.stringify({ name: 'agenthub', version: '0.2.0' }),
      );

      const mockExec = vi.fn((cmd: string, args: string[]) => {
        executedCommands.push({ cmd, args });
        if (cmd === 'git' && args[0] === 'tag') {
          return { stdout: 'v0.2.0\nv0.1.0\n', status: 0 };
        }
        if (cmd === 'git' && args[0] === 'status') {
          return { stdout: '', status: 0 };
        }
        return { stdout: 'ok', status: 0 };
      });

      const mockRestartService = vi.fn(() => {
        serviceRestarted = true;
        return { restarted: true, message: 'Mock service restarted' };
      });

      const logs: string[] = [];
      const result = await cmdUpdate(config, [], {
        projectRoot: fakeGitDir,
        exec: mockExec,
        restartService: mockRestartService,
        log: (msg) => logs.push(msg),
      });

      expect(result.success).toBe(true);
      expect(result.tag).toBe('v0.2.0');
      expect(result.version).toBe('0.2.0');
      expect(serviceRestarted).toBe(true);

      // Verify git fetch --tags was called
      expect(
        executedCommands.some(
          (c) => c.cmd === 'git' && c.args.includes('fetch') && c.args.includes('--tags'),
        ),
      ).toBe(true);

      // Verify checkout latest tag
      expect(
        executedCommands.some(
          (c) => c.cmd === 'git' && c.args[0] === 'checkout' && c.args[1] === 'v0.2.0',
        ),
      ).toBe(true);

      // Verify rebuild
      expect(
        executedCommands.some(
          (c) => c.cmd === 'npm' && c.args[0] === 'run' && c.args[1] === 'build',
        ),
      ).toBe(true);
      expect(
        executedCommands.some(
          (c) => c.cmd === 'npm' && c.args[0] === 'run' && c.args[1] === 'build:web',
        ),
      ).toBe(true);
    });

    it('falls back to git pull if no release tags exist', async () => {
      const config = loadConfig();
      const executedCommands: { cmd: string; args: string[] }[] = [];

      const fakeGitDir = path.join(tmpDir, 'fake-git-notags');
      fs.mkdirSync(path.join(fakeGitDir, '.git'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeGitDir, 'package.json'),
        JSON.stringify({ name: 'agenthub', version: '0.1.0' }),
      );

      const mockExec = vi.fn((cmd: string, args: string[]) => {
        executedCommands.push({ cmd, args });
        if (cmd === 'git' && args[0] === 'tag') {
          return { stdout: '', status: 0 };
        }
        if (cmd === 'git' && args[0] === 'status') {
          return { stdout: '', status: 0 };
        }
        return { stdout: 'ok', status: 0 };
      });

      const mockRestartService = vi.fn(() => ({
        restarted: true,
        message: 'Restarted',
      }));

      const result = await cmdUpdate(config, [], {
        projectRoot: fakeGitDir,
        exec: mockExec,
        restartService: mockRestartService,
        log: () => {},
      });

      expect(result.success).toBe(true);
      expect(
        executedCommands.some((c) => c.cmd === 'git' && c.args[0] === 'pull'),
      ).toBe(true);
    });
  });
});
