import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { FastifyInstance } from 'fastify';
import { createServer } from '../src/api/server.js';
import { createContext, DaemonContext } from '../src/daemon.js';
import { loadConfig, type AgentHubConfig } from '../src/config.js';
import { getOrCreateToken } from '../src/auth.js';
import { cmdAsk, inboxEntriesAfter } from '../src/cli-main.js';

describe('worker questions and inbox', () => {
  let tmpDir: string;
  let worktree: string;
  let ctx: DaemonContext;
  let server: FastifyInstance;
  let config: AgentHubConfig;
  let events: Array<{ type: string; payload: Record<string, unknown> }>;
  const cwd = process.cwd();

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-ask-'));
    process.env.AGENTHUB_HOME = tmpDir;
    process.env.AGENTHUB_AGY_HOMES = path.join(tmpDir, 'agy-homes');
    fs.mkdirSync(process.env.AGENTHUB_AGY_HOMES, { recursive: true });
    getOrCreateToken(path.join(tmpDir, 'token'));
    config = loadConfig(tmpDir);
    ctx = createContext(config);
    ctx.scheduler.stop();
    server = await createServer(ctx.service, config);
    await server.listen({ port: 0, host: '127.0.0.1' });
    config.port = (server.server.address() as net.AddressInfo).port;

    worktree = path.join(tmpDir, 'wt');
    fs.mkdirSync(path.join(worktree, '.agenthub'), { recursive: true });
    fs.writeFileSync(path.join(worktree, '.agenthub', 'task.md'), '# task');
    ctx.projectRepo.insert({ id: 'proj', name: 'proj', path: tmpDir, defaultBranch: 'main', envTemplate: null, maxParallel: 1 });
    ctx.taskRepo.insert({ id: 'proj/t', projectId: 'proj', slug: 't', title: 'Task T', status: 'running' });
    ctx.taskRepo.update('proj/t', { worktreePath: worktree });
    events = [];
    const bus = ctx.scheduler.getEventBus();
    const emit = bus.emit.bind(bus);
    bus.emit = ((type: string, taskId: string, payload: Record<string, unknown> = {}) => {
      events.push({ type, payload });
      return emit(type as never, taskId, payload as never);
    }) as typeof bus.emit;
  });

  afterEach(async () => {
    process.chdir(cwd);
    delete process.env.AGENTHUB_TASK_ID;
    process.exitCode = undefined;
    await server.close();
    ctx.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.AGENTHUB_HOME;
    delete process.env.AGENTHUB_AGY_HOMES;
  });

  it('writes messages for a running task into its inbox and refuses other states', () => {
    ctx.service.sendTaskMessage('proj~t', { message: 'Giữ API cũ', from: 'telegram' });
    const inbox = fs.readFileSync(path.join(worktree, '.agenthub', 'inbox.md'), 'utf8');
    expect(inbox).toMatch(/^## \S+ · telegram\nGiữ API cũ\n/);
    expect(events.map((event) => event.type)).toContain('task.message');

    ctx.taskRepo.update('proj/t', { status: 'queued' });
    expect(() => ctx.service.sendTaskMessage('proj/t', { message: 'x' })).toThrow(/không đang chạy/);
  });

  it('routes a question to the user when the brain is not in auto mode', () => {
    const asked = ctx.service.askFromWorker('proj/t', { question: 'Đổi API hay giữ?' });
    expect(asked.routedTo).toBe('user');
    expect(events.find((event) => event.type === 'task.question')?.payload).toMatchObject({ question: 'Đổi API hay giữ?', routedTo: 'user' });
  });

  it('hands the question to the brain when the project brain runs in auto mode', () => {
    ctx.service.updateProject('proj', { settings: { brain: { mode: 'auto' } } });
    const chat = { getOrCreateSession: vi.fn(), sendMessage: vi.fn(() => ({})) };
    const original = ctx.service.chatService;
    ctx.service.chatService = chat as unknown as typeof original;
    try {
      const asked = ctx.service.askFromWorker('proj/t', { question: 'Đổi API hay giữ?' });
      expect(asked.routedTo).toBe('brain');
      expect(chat.getOrCreateSession).toHaveBeenCalledWith('brain:proj', expect.objectContaining({ kind: 'brain', projectId: 'proj' }));
      expect(chat.sendMessage.mock.calls[0][1]).toContain('hub_task_message với id "proj/t"');
    } finally {
      ctx.service.chatService = original;
    }
  });

  it('keeps only inbox entries written after the question', () => {
    const inbox = '## 2026-12-25T04:00:00.000Z · hub\ncũ\n\n## 2026-12-25T04:05:00.000Z · brain\nGiữ API cũ\n\n';
    expect(inboxEntriesAfter(inbox, '2026-12-25T04:01:00.000Z')).toEqual(['## 2026-12-25T04:05:00.000Z · brain\nGiữ API cũ']);
    expect(inboxEntriesAfter(inbox, '2026-12-25T05:00:00.000Z')).toEqual([]);
  });

  it('agenthub ask returns the answer written to the inbox, or tells the worker to block', async () => {
    process.env.AGENTHUB_TASK_ID = 'proj/t';
    process.chdir(path.join(worktree, '.agenthub'));
    const logs: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      const pending = cmdAsk(config, ['Đổi', 'API?'], { timeoutMs: 5000, pollMs: 50 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      ctx.service.sendTaskMessage('proj/t', { message: 'Giữ API cũ', from: 'brain' });
      await pending;
      expect(logs.join('\n')).toContain('Giữ API cũ');
      expect(process.exitCode).toBeUndefined();

      logs.length = 0;
      await cmdAsk(config, ['Còn', 'gì?'], { timeoutMs: 200, pollMs: 50 });
      expect(logs.join('\n')).toContain('BLOCKED');
      expect(process.exitCode).toBe(2);
    } finally {
      console.log = log;
    }
  });
});
