/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../src/engines/index.js';
import { buildAssetStyleSuggestionPrompt, suggestAssetStyle } from '../src/style-suggestion.js';
import { selectReviewerEngine, defaultReviewerOrder } from '../src/reviewer-select.js';

const roots: string[] = [];
const project = { id: 'demo', name: 'Demo', path: '/tmp/game', settings: JSON.stringify({ assets: { outputDir: 'art/out' } }) } as any;
const profile = (name: string, engine = 'codex', authState: string | null = 'ok') => ({ name, engine, enabled: true, authState }) as any;
const fakeEngine = (impl: (opts: any) => void): Engine => ({
  id: 'codex', family: () => 'codex', detectQuota: () => ({ exhausted: false }), detectAuthError: () => ({ expired: false }), detectTransientError: () => false,
  spawn: (opts: any) => { const child = new EventEmitter() as any; child.pid = undefined; impl({ ...opts, child }); return child; },
});
const baseDeps = (engine: Engine, profiles = [profile('p')], timeoutMs?: number) => {
  const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'style-suggest-')); roots.push(hubHome);
  return { project, profiles, engines: new Map([['codex', engine]]), hubHome, timeoutMs };
};
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('asset style suggestion', () => {
  it('uses read-only project cwd, parses fenced JSON, returns selection metadata and removes temp output', async () => {
    const engine = fakeEngine(({ outputPath, child, ...opts }) => {
      expect(opts.readOnly).toBe(true); expect(opts.cwd).toBe(project.path);
      fs.writeFileSync(outputPath, 'Here is the result:\n```json\n{"style":"  warm pixel art, bold outlines ","summary":"Đã suy luận phong cách."}\n```');
      setImmediate(() => child.emit('exit', 0));
    });
    const deps = baseDeps(engine);
    const result = await suggestAssetStyle(deps);
    expect(result).toEqual({ style: 'warm pixel art, bold outlines', summary: 'Đã suy luận phong cách.', engine: 'codex', model: 'gpt-5.6-luna', profile: 'p' });
    expect(fs.readdirSync(path.join(deps.hubHome, 'tmp'))).toEqual([]);
  });

  it('falls back to the log and prefers the last JSON object over the echoed prompt example', async () => {
    const engine = fakeEngine(({ logPath, child }) => {
      fs.writeFileSync(logPath, 'prompt: Output ONLY a JSON object {"style":"...","summary":"..."}\nanswer: {"style":"flat vector, thick outlines","summary":"Ít thông tin.","meta":{"n":1}}');
      setImmediate(() => child.emit('exit', 0));
    });
    const result = await suggestAssetStyle(baseDeps(engine));
    expect(result.style).toBe('flat vector, thick outlines');
    expect(result.summary).toBe('Ít thông tin.');
  });

  it('returns 503 when no usable profile exists', async () => {
    const deps = baseDeps(fakeEngine(() => {}), []);
    await expect(suggestAssetStyle(deps)).rejects.toMatchObject({ statusCode: 503 });
  });

  it('returns 502 for garbage output', async () => {
    const deps = baseDeps(fakeEngine(({ outputPath, child }) => { fs.writeFileSync(outputPath, 'no json'); setImmediate(() => child.emit('exit', 0)); }));
    await expect(suggestAssetStyle(deps)).rejects.toMatchObject({ statusCode: 502 });
  });

  it('returns 504 on timeout and cleans temporary files', async () => {
    const deps = baseDeps(fakeEngine(() => {}), [profile('p')], 5);
    await expect(suggestAssetStyle(deps)).rejects.toMatchObject({ statusCode: 504 });
    expect(fs.readdirSync(path.join(deps.hubHome, 'tmp'))).toEqual([]);
  });

  it('builds a read-only prompt with content restrictions, resolved assets path, and current prompt', () => {
    const prompt = buildAssetStyleSuggestionPrompt(project, 'Keep the hand-drawn look');
    expect(prompt).toContain('READ-ONLY MODE'); expect(prompt).toContain('must not modify, create, or delete any file');
    expect(prompt).toContain('/tmp/game/art/out'); expect(prompt).toContain('Keep the hand-drawn look');
    expect(prompt).toContain('Do not specify camera angle'); expect(prompt).toContain('image size or resolution');
    expect(prompt).toContain('file format'); expect(prompt).toContain('word "background"');
  });
});

describe('shared reviewer selector', () => {
  const engine = fakeEngine(() => {});
  it('honors order and skips auth-invalid and quota-exhausted profiles', () => {
    const engines = new Map([['codex', engine], ['claude-review', engine]]);
    const picked = selectReviewerEngine(defaultReviewerOrder, { engines, profiles: [profile('expired', 'codex', 'expired'), profile('quota', 'codex'), profile('claude', 'claude')], isExhausted: (name) => name === 'quota' });
    expect(picked?.profile.name).toBe('claude');
    expect(picked?.model).toBe('sonnet');
  });
  it('falls back to an enabled profile when reviewer order has no engine match', () => {
    const picked = selectReviewerEngine([], { engines: new Map([['codex', engine]]), profiles: [profile('fallback')] });
    expect(picked?.profile.name).toBe('fallback');
  });
  it('excludes the arbiter engine and does not use fallback', () => {
    const picked = selectReviewerEngine([], { engines: new Map([['codex', engine], ['claude-review', engine]]), profiles: [profile('c', 'codex'), profile('cl', 'claude')] }, { excludeEngine: 'claude' });
    expect(picked?.profile.name).toBe('c');
    expect(selectReviewerEngine([], { engines: new Map([['codex', engine]]), profiles: [profile('c', 'codex')] }, { excludeEngine: 'codex' })).toBeUndefined();
  });
});
