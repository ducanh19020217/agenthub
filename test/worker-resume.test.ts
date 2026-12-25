import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexEngine, codexSessionExists, codexSessionIdFromLog } from '../src/engines/index.js';
import { codexResumeSession, parseRunTime, RESUME_MAX_AGE_MS } from '../src/worker-resume.js';

const SESSION = '01a2ab6f-1be1-7850-b0e8-c1cf28c3ea48';
const HEADER = `OpenAI Codex v0.180.0\n--------\nworkdir: /tmp/x\nmodel: gpt\nsandbox: danger-full-access\nsession id: ${SESSION}\n--------\nuser\n...`;

const tmpDirs: string[] = [];
const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-resume-'));
  tmpDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeRollout(codexHome: string, when: Date, id = SESSION): void {
  const day = path.join(codexHome, 'sessions', String(when.getFullYear()), String(when.getMonth() + 1).padStart(2, '0'), String(when.getDate()).padStart(2, '0'));
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-25T11-21-55-${id}.jsonl`), '{}\n');
}

describe('codex session helpers', () => {
  it('reads the session id from the exec header', () => {
    expect(codexSessionIdFromLog(HEADER)).toBe(SESSION);
    expect(codexSessionIdFromLog('Error: thread/resume failed: no rollout found')).toBeUndefined();
  });

  it('finds a rollout only around the given day', () => {
    const home = tmp();
    const now = new Date('2026-12-25T05:00:00Z');
    writeRollout(home, now);
    expect(codexSessionExists(home, SESSION, now, now)).toBe(true);
    expect(codexSessionExists(home, '00000000-0000-0000-0000-000000000000', now, now)).toBe(false);
  });

  it('parses SQLite and ISO run times as UTC', () => {
    expect(parseRunTime('2026-12-25 04:00:00')?.toISOString()).toBe('2026-12-25T04:00:00.000Z');
    expect(parseRunTime('2026-12-25T04:00:00.000Z')?.toISOString()).toBe('2026-12-25T04:00:00.000Z');
    expect(parseRunTime(null)).toBeUndefined();
  });
});

describe('codexResumeSession', () => {
  const now = new Date('2026-12-25T05:00:00Z');
  const setup = () => {
    const home = tmp();
    writeRollout(home, now);
    const profile = { name: 'codex-a', engine: 'codex', home };
    const run = { engine: 'codex', profileName: 'codex-a', kind: 'worker', startedAt: '2026-12-25 04:00:00', endedAt: '2026-12-25 04:30:00', logPath: '/log' };
    return { profile, run, read: () => HEADER };
  };

  it('continues the last worker run on the same Codex profile', () => {
    const { profile, run, read } = setup();
    const reviewer = { ...run, engine: 'claude', kind: 'reviewer' };
    expect(codexResumeSession([run, reviewer], profile, now, read)).toBe(SESSION);
  });

  it('starts cold when the profile, engine, age, log or rollout does not fit', () => {
    const { profile, run, read } = setup();
    expect(codexResumeSession([run], { ...profile, name: 'codex-b' }, now, read)).toBeUndefined();
    expect(codexResumeSession([{ ...run, engine: 'agy' }], profile, now, read)).toBeUndefined();
    const old = new Date(now.getTime() + RESUME_MAX_AGE_MS + 60_000);
    expect(codexResumeSession([run], profile, old, read)).toBeUndefined();
    expect(codexResumeSession([run], profile, now, () => 'no header')).toBeUndefined();
    expect(codexResumeSession([run], profile, now, () => { throw new Error('gone'); })).toBeUndefined();
    expect(codexResumeSession([run], { ...profile, home: tmp() }, now, read)).toBeUndefined();
    expect(codexResumeSession([], profile, now, read)).toBeUndefined();
  });
});

describe('CodexEngine resume arguments', () => {
  it('spawns `exec resume <id> <prompt>` without -C or --sandbox', async () => {
    const dir = tmp();
    const dumpScript = path.join(dir, 'dump-args.mjs');
    fs.writeFileSync(dumpScript, `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(process.argv[process.argv.length - 1], JSON.stringify(process.argv));
`, { mode: 0o755 });
    const profile = { name: 'codex-a', engine: 'codex' as const, kind: 'default', home: null, email: null, enabled: 1, autoCreated: 0, createdAt: '2026-01-01' };
    const run = async (sandbox: 'off' | 'workspace-write') => {
      const out = path.join(dir, `args-${sandbox}.json`);
      const child = new CodexEngine(dumpScript, sandbox).spawn({
        profile, model: 'codex:gpt-5.6-luna', cwd: dir, prompt: out, logPath: path.join(dir, `${sandbox}.log`), codexSandbox: sandbox, resumeSessionId: SESSION,
      } as Parameters<CodexEngine['spawn']>[0]);
      await new Promise<void>((resolve) => child.on('exit', () => resolve()));
      return (JSON.parse(fs.readFileSync(out, 'utf8')) as string[]).slice(2);
    };
    const off = await run('off');
    expect(off.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(off).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(off).not.toContain('-C');
    expect(off.slice(-2)).toEqual([SESSION, path.join(dir, 'args-off.json')]);
    const write = await run('workspace-write');
    expect(write).not.toContain('--sandbox');
    expect(write.slice(-2)[0]).toBe(SESSION);
  });
});
