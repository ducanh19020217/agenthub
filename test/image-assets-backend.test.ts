import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { openDatabase, EventRepo, ProfileModelRepo, ProfileRepo, ProjectRepo, QuotaMarkRepo, RunRepo, TaskRepo } from '../src/db/index.js';
import { AgyEngine, CodexEngine } from '../src/engines/index.js';
import { QuotaService, getModelFamily } from '../src/quota/index.js';
import { AppService } from '../src/services/index.js';
import { computeEffectiveConfig } from '../src/effective-config.js';
import { applyPreset } from '../src/presets.js';
import { mergeProjectSettings, parseProjectSettings } from '../src/projects/settings.js';
import { Scheduler, assetWorkerTextFamily, buildAssetWorkerPrompt, quotaFamilyForRun } from '../src/scheduler/index.js';
import { parseResetTimeOrNull } from '../src/engines/index.js';

const tempDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];
const schedulers: Scheduler[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRepos(dir = tempDir('agenthub-image-db-')) {
  const db = openDatabase(path.join(dir, 'hub.db'));
  databases.push(db);
  return { db, profileRepo: new ProfileRepo(db), profileModelRepo: new ProfileModelRepo(db), projectRepo: new ProjectRepo(db), quotaMarkRepo: new QuotaMarkRepo(db) };
}

afterEach(() => {
  for (const scheduler of schedulers.splice(0)) scheduler.stop();
  for (const db of databases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('image model options and quota families', () => {
  it('keeps image size and format task-scoped in the scheduler prompt', () => {
    const prompt = buildAssetWorkerPrompt('Draw a UI icon', 'assets/generated', 'flat pixel art');
    expect(prompt).toContain('Follow the task description for requested size and format');
    expect(prompt).toContain('choose a sensible size');
    expect(prompt).toContain('use PNG');
    expect(prompt).toContain('Project-wide art direction (apply to every image to keep assets consistent): flat pixel art');
    expect(prompt).not.toContain('Requested size:');
    expect(prompt).not.toContain('format: png');
  });

  it('reports image support only for enabled logged-in agy/codex profiles, and keeps models text-only', () => {
    const dir = tempDir('agenthub-image-models-');
    const { profileRepo, profileModelRepo, projectRepo } = makeRepos(dir);
    const codexHome = path.join(dir, 'codex');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
    const claudeHome = path.join(dir, 'claude');
    fs.mkdirSync(claudeHome, { recursive: true });
    fs.writeFileSync(path.join(claudeHome, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'claude@example.com' } }));
    profileRepo.upsert({ name: 'agy-in', engine: 'agy', kind: 'keyring', email: 'agy@example.com', enabled: 1 });
    profileRepo.upsert({ name: 'codex-in', engine: 'codex', kind: 'isolated', home: codexHome, email: null, enabled: 1 });
    profileRepo.upsert({ name: 'claude-in', engine: 'claude', kind: 'isolated', home: claudeHome, enabled: 1 });
    profileRepo.upsert({ name: 'agy-out', engine: 'agy', kind: 'keyring', email: 'logged-out@example.com', enabled: 1, authState: 'not_logged_in' });
    profileRepo.upsert({ name: 'agy-disabled', engine: 'agy', kind: 'keyring', email: 'disabled@example.com', enabled: 0 });
    // Credentials on disk but the hub reports it logged out: not usable for image runs.
    profileRepo.upsert({ name: 'codex-stale', engine: 'codex', kind: 'isolated', home: codexHome, email: null, enabled: 1, authState: 'not_logged_in' });
    const config = loadConfig(dir);
    const result = AppService.prototype.getModelOptions.call({ profileRepo, profileModelRepo, projectRepo, config } as never);
    expect(result.imageSupport).toEqual({ available: true, reason: null, profiles: ['agy-in', 'codex-in'] });
    expect(result.imageModels.filter((item) => item.engine === 'agy').every((item) => item.available && item.profiles.join() === 'agy-in')).toBe(true);
    expect(result.imageModels.filter((item) => item.engine === 'codex').every((item) => item.available && item.profiles.join() === 'codex-in')).toBe(true);
    expect(result.imageModels.every((item) => item.capability === 'image')).toBe(true);
    expect(result.imageModels.map((item) => [item.id, item.name, item.displayName])).toEqual([
      ['image:agy:gemini-nano-banana-2.1', 'Antigravity (Gemini)', 'Antigravity (Gemini)'],
      ['image:codex:gpt-image', 'Codex (GPT Image)', 'Codex (GPT Image)'],
    ]);
    expect(result.defaultImageModelChain).toEqual(config.imageModelChain);
    expect(result.models.every((item) => item.capability === 'text' && !item.id.startsWith('image:'))).toBe(true);
    expect(result.imageSupport.profiles).not.toContain('claude-in');
    expect(result.imageSupport.profiles).not.toContain('agy-out');
    expect(result.imageSupport.profiles).not.toContain('agy-disabled');
    expect(result.imageSupport.profiles).not.toContain('codex-stale');
  });

  it('returns the localized unavailable reason when no eligible image profile exists', () => {
    const dir = tempDir('agenthub-no-image-models-');
    const { profileRepo, profileModelRepo, projectRepo } = makeRepos(dir);
    profileRepo.upsert({ name: 'claude-only', engine: 'claude', kind: 'isolated', home: dir, enabled: 1 });
    const result = AppService.prototype.getModelOptions.call({ profileRepo, profileModelRepo, projectRepo, config: loadConfig(dir) } as never);
    expect(result.imageSupport.available).toBe(false);
    expect(result.imageSupport.reason).toContain('Chưa có tài khoản agy/codex');
    expect(result.imageSupport.profiles).toEqual([]);
    expect(result.imageModels.every((item) => !item.available && item.profiles.length === 0)).toBe(true);
  });

  it('keeps image and text quota marks separate while propagating each family to same-email profiles', () => {
    const { profileRepo, quotaMarkRepo } = makeRepos();
    profileRepo.upsert({ name: 'agy-a', engine: 'agy', kind: 'isolated', email: 'same@example.com', enabled: 1 });
    profileRepo.upsert({ name: 'agy-b', engine: 'agy', kind: 'isolated', email: 'same@example.com', enabled: 1 });
    profileRepo.upsert({ name: 'codex-a', engine: 'codex', kind: 'codex', email: null, enabled: 1 });
    const quota = new QuotaService(quotaMarkRepo, profileRepo);
    quota.mark('agy-a', 'image-agy', 3600, 'image exhausted');
    expect(quota.isExhausted('agy-a', 'image-agy')).toBe(true);
    expect(quota.isExhausted('agy-b', 'image-agy')).toBe(true);
    expect(quota.isExhausted('agy-a', 'gemini')).toBe(false);
    quota.mark('agy-a', 'gemini', 3600, 'text exhausted');
    expect(quota.isExhausted('agy-b', 'gemini')).toBe(true);
    expect(quota.isExhausted('agy-a', 'image-agy')).toBe(true);
    quota.mark('codex-a', 'image-codex', 3600, 'image exhausted');
    expect(quota.isExhausted('codex-a', 'codex')).toBe(false);
    expect(getModelFamily('image:codex:gpt-image')).toBe('image-codex');
  });

  it('rotates an asset chain across agy profiles then Codex, leaves text runnable, and waits after exhaustion', async () => {
    const dir = tempDir('agenthub-image-rotation-');
    const { db, profileRepo, projectRepo, quotaMarkRepo } = makeRepos(dir);
    const taskRepo = new TaskRepo(db);
    const runRepo = new RunRepo(db);
    const eventRepo = new EventRepo(db);
    const codexHome = path.join(dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
    profileRepo.upsert({ name: 'agy-a', engine: 'agy', kind: 'keyring', email: 'a@example.com', enabled: 1 });
    profileRepo.upsert({ name: 'agy-b', engine: 'agy', kind: 'keyring', email: 'b@example.com', enabled: 1 });
    profileRepo.upsert({ name: 'codex-c', engine: 'codex', kind: 'isolated', home: codexHome, email: null, enabled: 1 });
    const repoPath = path.join(dir, 'repo');
    fs.mkdirSync(repoPath, { recursive: true });
    projectRepo.insert({ id: 'game', name: 'Game', path: repoPath, defaultBranch: 'main', envTemplate: null, maxParallel: 3, settings: JSON.stringify({ assets: { enabled: true, allowedProfiles: [] } }) });
    const config = loadConfig(dir);
    config.imageModelChain = ['image:agy:gemini-nano-banana-2.1', 'image:codex:gpt-image'];
    const scheduler = new Scheduler(config, taskRepo, runRepo, eventRepo, projectRepo, profileRepo, quotaMarkRepo,
      new Map([['agy', new AgyEngine('/mock/agy')], ['codex', new CodexEngine('/mock/codex')]]));
    schedulers.push(scheduler);
    const internal = scheduler as unknown as {
      stopped: boolean;
      running: Map<string, unknown>;
      findModelProfilePair(task: unknown): { model: string; profileName: string } | null;
      handleRunCompletion(taskId: string, rt: unknown): Promise<void>;
    };
    internal.stopped = true;
    scheduler.getEventBus().on('task.failover', () => { internal.stopped = true; });
    taskRepo.insert({ id: 'game/asset', projectId: 'game', slug: 'asset', title: 'Asset', kind: 'asset', modelChain: JSON.stringify(config.imageModelChain), status: 'queued' });
    projectRepo.insert({ id: 'restricted', name: 'Restricted', path: repoPath, defaultBranch: 'main', envTemplate: null, maxParallel: 3, settings: JSON.stringify({ assets: { enabled: true, allowedProfiles: ['agy-b'] } }) });
    taskRepo.insert({ id: 'restricted/asset', projectId: 'restricted', slug: 'asset', title: 'Restricted asset', kind: 'asset', modelChain: JSON.stringify(config.imageModelChain), status: 'queued' });
    const asset = taskRepo.get('game/asset')!;
    const quota = new QuotaService(quotaMarkRepo, profileRepo);

    expect(internal.findModelProfilePair(asset)).toEqual({ model: config.imageModelChain[0], profileName: 'agy-a' });
    expect(internal.findModelProfilePair(taskRepo.get('restricted/asset')!)).toEqual({ model: config.imageModelChain[0], profileName: 'agy-b' });
    const triggerQuotaRun = async (n: number, profileName: string, model: string, engine: AgyEngine | CodexEngine) => {
      const task = taskRepo.get('game/asset')!;
      taskRepo.update(task.id, { status: 'running' });
      const runId = `image-quota-${n}`;
      const logPath = path.join(dir, `${runId}.log`);
      fs.writeFileSync(logPath, 'worker output\nimage generation limit reached\n');
      runRepo.insert({ id: runId, taskId: task.id, engine: engine.id, model, profileName, logPath });
      const rt = {
        runId, taskId: task.id, pid: 0, pidStart: null, engine, model, profileName, projectId: 'game',
        startTime: Date.now() - 1000, timeoutMs: 60_000, timeoutAt: Date.now() + 60_000,
        retryCount: 0, lastOutputAt: Date.now(), lastActivityAt: Date.now(), activitySource: 'terminal',
        activityCheckedAt: Date.now(), cachedConversationMtime: 0, cachedWorktreeMtime: 0, usageBefore: null,
      };
      internal.running.set(task.id, rt);
      internal.stopped = false;
      await internal.handleRunCompletion(task.id, rt);
      internal.stopped = true;
    };

    await triggerQuotaRun(1, 'agy-a', config.imageModelChain[0], new AgyEngine('/mock/agy'));
    expect(quota.isExhausted('agy-a', 'image-agy')).toBe(true);
    expect(quota.isExhausted('agy-a', 'gemini')).toBe(false);
    expect(eventRepo.getByTask('game/asset').some((event) => event.type === 'task.failover')).toBe(true);
    expect(internal.findModelProfilePair(asset)).toEqual({ model: config.imageModelChain[0], profileName: 'agy-b' });
    const codeTask = { ...asset, id: 'game/code', kind: 'code', modelChain: JSON.stringify(['gemini-4-hydrogen-high']) };
    expect(internal.findModelProfilePair(codeTask)).toEqual({ model: 'gemini-4-hydrogen-high', profileName: 'agy-a' });

    await triggerQuotaRun(2, 'agy-b', config.imageModelChain[0], new AgyEngine('/mock/agy'));
    expect(internal.findModelProfilePair(asset)).toEqual({ model: config.imageModelChain[1], profileName: 'codex-c' });
    await triggerQuotaRun(3, 'codex-c', config.imageModelChain[1], new CodexEngine('/mock/codex'));
    expect(quota.isExhausted('codex-c', 'image-codex')).toBe(true);
    const failures = eventRepo.getByTask('game/asset').filter((event) => event.type === 'task.failover');
    expect(JSON.parse(failures.at(-1)!.payload).to).toBeNull();
    // The final tick needs an accessible git project; otherwise the task waits for the project instead of quota.
    fs.rmSync(repoPath, { recursive: true, force: true });
    initGitRepo(repoPath);
    execFileSync('git', ['checkout', 'main'], { cwd: repoPath });
    internal.stopped = false;
    scheduler.tick();
    expect(taskRepo.get('game/asset')?.status).toBe('waiting_quota');
    expect(taskRepo.get('game/asset')?.waitReason).toBe('quota');
  });

  it('charges a text-quota error during an image run to the worker text family, and skips accounts out of worker quota', () => {
    expect(assetWorkerTextFamily('image:agy:gemini-nano-banana-2.1')).toBe('gemini');
    expect(assetWorkerTextFamily('image:codex:gpt-image')).toBe('codex');
    expect(assetWorkerTextFamily('gemini-4-hydrogen-high')).toBeNull();
    expect(quotaFamilyForRun('image:agy:gemini-nano-banana-2.1', 'out\nRESOURCE_EXHAUSTED 429: exhausted your quota\n')).toBe('gemini');
    expect(quotaFamilyForRun('image:agy:gemini-nano-banana-2.1', 'out\nimage generation limit reached\n')).toBe('image-agy');
    expect(quotaFamilyForRun('image:codex:gpt-image', 'You have hit your usage limit\n')).toBe('codex');
    expect(quotaFamilyForRun('image:codex:gpt-image', 'rate limit on image generation\n')).toBe('image-codex');
    expect(quotaFamilyForRun('gemini-4-hydrogen-high', 'image limit\n')).toBe('gemini');

    const dir = tempDir('agenthub-image-worker-quota-');
    const { db, profileRepo, projectRepo, quotaMarkRepo } = makeRepos(dir);
    const taskRepo = new TaskRepo(db);
    profileRepo.upsert({ name: 'agy-a', engine: 'agy', kind: 'keyring', email: 'a@example.com', enabled: 1 });
    profileRepo.upsert({ name: 'agy-b', engine: 'agy', kind: 'keyring', email: 'b@example.com', enabled: 1 });
    projectRepo.insert({ id: 'game', name: 'Game', path: path.join(dir, 'repo'), defaultBranch: 'main', envTemplate: null, maxParallel: 3, settings: JSON.stringify({ assets: { enabled: true } }) });
    const config = loadConfig(dir);
    const scheduler = new Scheduler(config, taskRepo, new RunRepo(db), new EventRepo(db), projectRepo, profileRepo, quotaMarkRepo,
      new Map([['agy', new AgyEngine('/mock/agy')]]));
    schedulers.push(scheduler);
    const internal = scheduler as unknown as { stopped: boolean; findModelProfilePair(task: unknown): { model: string; profileName: string } | null };
    internal.stopped = true;
    taskRepo.insert({ id: 'game/asset', projectId: 'game', slug: 'asset', title: 'Asset', kind: 'asset', modelChain: JSON.stringify(['image:agy:gemini-nano-banana-2.1']), status: 'queued' });
    new QuotaService(quotaMarkRepo, profileRepo).mark('agy-a', 'gemini', 3600, 'test');
    expect(internal.findModelProfilePair(taskRepo.get('game/asset')!)).toEqual({ model: 'image:agy:gemini-nano-banana-2.1', profileName: 'agy-b' });
  });
});

describe('image quota detection and mocked engine invocation', () => {
  it('detects image and existing text quota messages and distinguishes missing reset times', () => {
    const agy = new AgyEngine('/mock/agy');
    const codex = new CodexEngine('/mock/codex');
    expect(agy.detectQuota("You've reached your image generation limit").exhausted).toBe(true);
    expect(codex.detectQuota('image quota exceeded: RESOURCE_EXHAUSTED').exhausted).toBe(true);
    expect(agy.detectQuota('RESOURCE_EXHAUSTED (code 429): Individual quota reached').exhausted).toBe(true);
    expect(codex.detectQuota("You've hit your usage limit").exhausted).toBe(true);
    expect(parseResetTimeOrNull('image generation limit reached')).toBeNull();
    expect(parseResetTimeOrNull('try again in 2h 3m')).toBe(7440);
  });

  it('passes no text model for image runs (the account default is used) and never leaks the image label', async () => {
    const dir = tempDir('agenthub-image-cli-');
    const mockCli = path.join(dir, 'mock-cli.mjs');
    fs.writeFileSync(mockCli, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n');
    fs.chmodSync(mockCli, 0o755);
    const profile = { name: 'mock', engine: 'agy', kind: 'keyring', home: null, email: null, enabled: 1 } as never;
    const run = async (engine: AgyEngine | CodexEngine, model: string, name: string) => {
      const logPath = path.join(dir, `${name}.log`);
      const child = engine.spawn({ profile, model, cwd: dir, prompt: 'generate', logPath });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`mock CLI exited ${code}`)));
      });
      return JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).at(-1)!) as string[];
    };
    for (const [engine, model] of [
      [new AgyEngine(mockCli), 'image:agy:gemini-nano-banana-2.1'],
      [new CodexEngine(mockCli), 'image:codex:gpt-image'],
    ] as const) {
      const args = await run(engine, model, model.replace(/:/g, '_'));
      expect(args).not.toContain('--model');
      expect(args).not.toContain('-m');
      expect(args.some((arg) => arg.includes('image:'))).toBe(false);
    }
    // Text runs still pass their model.
    const agyText = await run(new AgyEngine(mockCli), 'gemini-4-hydrogen-high', 'agy-text');
    expect(agyText[agyText.indexOf('--model') + 1]).toBe('gemini-4-hydrogen-high');
    const codexText = await run(new CodexEngine(mockCli), 'codex:gpt-6', 'codex-text');
    expect(codexText[codexText.indexOf('-m') + 1]).toBe('gpt-6');
  });
});

function initGitRepo(repo: string, initialFiles: Record<string, Buffer | string> = {}): void {
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '--template='], { cwd: repo });
  execFileSync('git', ['checkout', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'AgentHub test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), 'test');
  for (const [relative, contents] of Object.entries(initialFiles)) {
    const file = path.join(repo, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'chore: initial'], { cwd: repo });
  execFileSync('git', ['checkout', '-b', 'agenthub/assets'], { cwd: repo });
}

function commitFiles(repo: string, files: Record<string, Buffer | string>): void {
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(repo, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'feat: add generated assets'], { cwd: repo });
}

const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

describe('asset diff validator', () => {
  it('approves valid PNGs and rejects invalid or out-of-directory changes and empty diffs', () => {
    const scheduler = Scheduler.prototype as unknown as { validateAssetTask: Scheduler['validateAssetTask'] };
    const check = (repo: string) => scheduler.validateAssetTask.call({}, { worktreePath: repo, baseRef: 'main', branch: 'agenthub/assets', slug: 'assets' } as never, { defaultBranch: 'main', settings: JSON.stringify({ assets: { outputDir: 'assets/generated' } }) } as never);

    const validRepo = tempDir('agenthub-valid-asset-');
    initGitRepo(validRepo);
    commitFiles(validRepo, { 'assets/generated/sprite.png': validPng });
    expect(check(validRepo)).toBeNull();

    const invalidRepo = tempDir('agenthub-invalid-asset-');
    initGitRepo(invalidRepo);
    commitFiles(invalidRepo, { 'assets/generated/sprite.png': 'not an image' });
    expect(check(invalidRepo)).toContain('does not have a valid');

    const modifiedRepo = tempDir('agenthub-modified-asset-');
    initGitRepo(modifiedRepo, { 'assets/generated/existing.png': validPng });
    commitFiles(modifiedRepo, { 'assets/generated/existing.png': 'corrupted image' });
    expect(check(modifiedRepo)).toContain('does not have a valid');

    const outsideRepo = tempDir('agenthub-outside-asset-');
    initGitRepo(outsideRepo);
    commitFiles(outsideRepo, { 'src/app.ts': 'code' });
    expect(check(outsideRepo)).toContain('outside assets/generated');

    const emptyRepo = tempDir('agenthub-empty-asset-');
    initGitRepo(emptyRepo);
    expect(check(emptyRepo)).toContain('no files were added or changed');
  });
});

describe('asset effective config and game preset', () => {
  it('reports global defaults and project values with the right sources and inherits an empty model chain', () => {
    const dir = tempDir('agenthub-effective-assets-');
    const config = loadConfig(dir);
    const project = { id: 'game', settings: JSON.stringify({ assets: { enabled: true, outputDir: 'art/out', stylePrompt: 'pixel art', modelChain: [] } }) } as never;
    const getEffective = (p: unknown) => computeEffectiveConfig({ config, projectRepo: { get: () => p as never } }, 'game');
    const defaults = getEffective({ id: 'game', settings: null });
    expect(defaults.assets.enabled).toEqual({ value: false, source: 'global' });
    expect(defaults.assets.modelChain.value).toEqual(config.imageModelChain);
    expect(defaults.assets.modelChain.source).toBe('global');
    const selected = getEffective(project);
    expect(selected.assets.enabled).toEqual({ value: true, source: 'project' });
    expect(selected.assets.outputDir).toEqual({ value: 'art/out', source: 'project' });
    expect(selected.assets.stylePrompt).toEqual({ value: 'pixel art', source: 'project' });
    expect(selected.assets.modelChain.value).toEqual(config.imageModelChain);
    expect(selected.assets.modelChain.source).toBe('global');
    expect(selected.assets).not.toHaveProperty('size');
    expect(selected.assets).not.toHaveProperty('format');
  });

  it('filters retired image ids from stored global config and falls back to the current defaults', () => {
    const dir = tempDir('agenthub-legacy-image-config-');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ imageModelChain: ['image:agy:gemini-2.5-flash-image'] }));
    expect(loadConfig(dir).imageModelChain).toEqual(['image:agy:gemini-nano-banana-2.1', 'image:codex:gpt-image']);
  });

  it('applies the game preset in dry-run and apply modes without dropping existing settings', () => {
    const project = { id: 'game', settings: JSON.stringify({ brain: { mode: 'auto' }, assets: { enabled: false, outputDir: 'old/assets' }, worktree: { install: 'skip' } }) } as never;
    let update: Record<string, unknown> | null = null;
    let merged: ReturnType<typeof parseProjectSettings> | null = null;
    const service = {
      projectRepo: { get: () => project },
      updateProject: (_id: string, patch: Record<string, unknown>) => {
        update = patch;
        merged = mergeProjectSettings(parseProjectSettings(project.settings), patch.settings as never);
      },
    } as never;
    const dry = applyPreset(service, { scope: 'project:game', preset: 'game', dryRun: true });
    expect(dry.applied).toBe(false);
    expect(update).toBeNull();
    const applied = applyPreset(service, { scope: 'project:game', preset: 'game', dryRun: false });
    expect(applied.applied).toBe(true);
    expect(update).toEqual({ settings: { preset: 'game', assets: { enabled: true, outputDir: 'assets/generated' } } });
    expect(merged?.brain.mode).toBe('auto');
    expect(merged?.worktree.install).toBe('skip');
    expect(merged?.assets).toMatchObject({ enabled: true, outputDir: 'assets/generated' });
  });
});
