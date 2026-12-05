import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, DEFAULT_IMAGE_MODEL_CHAIN } from '../src/config.js';
import { createContext } from '../src/daemon.js';
import { createServer } from '../src/api/server.js';
import { getOrCreateToken } from '../src/auth.js';
import type { Engine } from '../src/engines/index.js';

describe('asset task create API', () => {
  let tmpDir: string | undefined;
  let ctx: ReturnType<typeof createContext> | undefined;
  let server: Awaited<ReturnType<typeof createServer>> | undefined;

  afterEach(async () => {
    ctx?.scheduler.stop();
    if (server) await server.close();
    ctx?.db.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates kind/model chains, enablement, inherited chains, and returns kind on task rows', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-asset-api-'));
    const config = loadConfig(tmpDir);
    config.imageModelChain = [...DEFAULT_IMAGE_MODEL_CHAIN];
    const engines = new Map<string, Engine>();
    ctx = createContext(config, engines);
    ctx.scheduler.stop();
    const token = getOrCreateToken(config.tokenPath);
    const projectPath = path.join(tmpDir, 'project');
    fs.mkdirSync(projectPath, { recursive: true });
    const insertProject = (id: string, assets: Record<string, unknown>) => ctx!.projectRepo.insert({
      id, name: id, path: projectPath, defaultBranch: 'main', envTemplate: null, maxParallel: 2,
      settings: JSON.stringify({ assets }),
    });
    insertProject('enabled-project', { enabled: true, modelChain: ['image:agy:gemini-nano-banana-2.1'] });
    insertProject('legacy-project', { enabled: true, modelChain: ['image:agy:gemini-2.5-flash-image'] });
    insertProject('empty-chain-project', { enabled: true, modelChain: [] });
    insertProject('disabled-project', { enabled: false });
    server = await createServer(ctx.service, config);
    await server.ready();
    const headers = { host: `127.0.0.1:${config.port}`, authorization: `Bearer ${token}` };
    const create = (payload: Record<string, unknown>) => server!.inject({ method: 'POST', url: '/api/tasks', headers, payload: { slug: 'asset', title: 'Asset', ...payload } });

    expect((await create({ project: 'enabled-project', kind: 'asset', modelChain: ['gemini-4-hydrogen-high'] })).statusCode).toBe(400);
    expect((await create({ project: 'enabled-project', kind: 'code', modelChain: ['image:agy:gemini-nano-banana-2.1'] })).statusCode).toBe(400);
    expect((await create({ project: 'disabled-project', kind: 'asset' })).statusCode).toBe(400);
    expect((await create({ project: 'enabled-project', kind: 'code', assetSize: '1024x1024' })).statusCode).toBe(400);
    expect((await create({ project: 'enabled-project', kind: 'asset', assetSize: 'wide' })).statusCode).toBe(400);
    expect((await create({ project: 'enabled-project', kind: 'asset', assetFormat: 'gif' })).statusCode).toBe(400);

    const projectChain = await create({ project: 'enabled-project', kind: 'asset', body: 'Create a sprite', assetSize: '512x256', assetFormat: 'webp' });
    expect(projectChain.statusCode).toBe(201);
    expect(JSON.parse(projectChain.body)).toMatchObject({ kind: 'asset', modelChain: '["image:agy:gemini-nano-banana-2.1"]', body: 'Create a sprite\n\n## Yêu cầu ảnh\n- Kích thước: 512x256\n- Định dạng: webp' });

    const legacyChain = await create({ project: 'legacy-project', kind: 'asset' });
    expect(legacyChain.statusCode).toBe(201);
    expect(JSON.parse(legacyChain.body).modelChain).toBe(JSON.stringify(DEFAULT_IMAGE_MODEL_CHAIN));

    const globalChain = await create({ project: 'empty-chain-project', slug: 'global-chain', kind: 'asset' });
    expect(globalChain.statusCode).toBe(201);
    expect(JSON.parse(globalChain.body).modelChain).toBe(JSON.stringify(DEFAULT_IMAGE_MODEL_CHAIN));
    const detail = await server.inject({ method: 'GET', url: '/api/tasks/enabled-project~asset', headers });
    expect(detail.statusCode).toBe(200);
    expect(JSON.parse(detail.body).kind).toBe('asset');

    // A rejected asset task must not leave a partial batch behind.
    const batch = await server.inject({ method: 'POST', url: '/api/batches', headers, payload: {
      project: 'disabled-project', title: 'Mixed',
      tasks: [{ slug: 'ok-code', title: 'Code' }, { slug: 'bad-asset', title: 'Asset', kind: 'asset' }],
    } });
    expect(batch.statusCode).toBe(400);
    expect(ctx.taskRepo.get('disabled-project/ok-code')).toBeUndefined();
    const batches = await server.inject({ method: 'GET', url: '/api/batches?project=disabled-project', headers });
    const batchList = JSON.parse(batches.body);
    expect(Array.isArray(batchList) ? batchList : batchList.items).toHaveLength(0);

    const assetBatch = await server.inject({ method: 'POST', url: '/api/batches', headers, payload: {
      project: 'enabled-project', title: 'Asset batch',
      tasks: [{ slug: 'batch-asset', title: 'Batch asset', kind: 'asset', body: 'Draw icon', assetSize: '64x64', assetFormat: 'png' }],
    } });
    expect(assetBatch.statusCode).toBe(201);
    expect(ctx.taskRepo.get('enabled-project/batch-asset')?.body).toBe('Draw icon\n\n## Yêu cầu ảnh\n- Kích thước: 64x64\n- Định dạng: png');
    const invalidBatch = await server.inject({ method: 'POST', url: '/api/batches', headers, payload: {
      project: 'enabled-project', title: 'Invalid batch', tasks: [{ slug: 'bad-size', title: 'Bad size', kind: 'asset', assetSize: 'bad' }],
    } });
    expect(invalidBatch.statusCode).toBe(400);
  });
});
