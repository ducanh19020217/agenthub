import fs from 'node:fs';
import { hubVersion } from '../version.js';
import { execFile } from 'node:child_process';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { getTokenPath, readExistingToken } from '../auth.js';
import { toRouteId, toTaskId } from '../utils/task-id.js';
import { formatRunnableCapacity, QuotaCapacitySnapshot } from '../quota/format.js';
import { formatYYYYMMDD } from '../integrations/openproject/time.js';

export class DaemonDownError extends Error {
  constructor(message = 'AgentHub daemon chưa chạy: `agenthub install-service` hoặc `agenthub daemon`') {
    super(message);
    this.name = 'DaemonDownError';
  }
}

export function handleError(err: unknown): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  const errorObj = err as { name?: string; message?: string; code?: string; cause?: { code?: string } } | undefined;
  if (
    err instanceof DaemonDownError ||
    errorObj?.code === 'ECONNREFUSED' ||
    errorObj?.cause?.code === 'ECONNREFUSED' ||
    errorObj?.message?.includes('fetch failed') ||
    errorObj?.message?.includes('ECONNREFUSED')
  ) {
    return {
      content: [{
        type: 'text',
        text: 'AgentHub daemon chưa chạy: `agenthub install-service` hoặc `agenthub daemon`',
      }],
      isError: true,
    };
  }
  return {
    content: [{
      type: 'text',
      text: `Lỗi: ${errorObj?.message || String(err)}`,
    }],
    isError: true,
  };
}

export function formatElapsed(ms: number): string {
  if (ms < 60000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${remMins}m`;
}

function parseDbTime(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  // SQLite datetime('now') trả 'YYYY-MM-DD HH:MM:SS' (UTC, không có Z).
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function formatRunDuration(run: { durationMs?: number | null; startedAt?: string | null; endedAt?: string | null; outcome?: string | null }): string {
  if (typeof run.durationMs === 'number') return formatElapsed(run.durationMs);
  const start = parseDbTime(run.startedAt);
  const end = parseDbTime(run.endedAt);
  if (start !== null && end !== null) return formatElapsed(Math.max(0, end - start));
  if (run.endedAt || run.outcome) return 'đã kết thúc';
  return start !== null ? `đang chạy ${formatElapsed(Date.now() - start)}` : 'đang chạy';
}

export function formatUntil(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatProfileSummary(p: {
  name: string;
  engine: string;
  enabled: boolean | number;
  duplicateWarning?: boolean;
  quotaMarks?: Array<{ family: string; until: number; reason?: string | null }>;
  usage?: Array<{ grp: string; window: string; remainingPct: number; resetAt: number }>;
  slotsUsed?: number;
  slotsTotal?: number;
  authState?: string | null;
  authMessage?: string | null;
  verifyUrl?: string | null;
}): string {
  if (!p.enabled) return `${p.name}(tắt)`;
  if (p.authState === 'needs_verification') {
    return `${p.name}(cần xác minh)`;
  }
  if (p.authState === 'not_logged_in') {
    return `${p.name}(chưa đăng nhập)`;
  }
  if (p.authState === 'error') {
    return `${p.name}(lỗi xác thực)`;
  }
  const marks = p.quotaMarks || [];
  if (p.engine === 'codex') {
    const mark = marks.find((m) => m.family === 'codex');
    const reasonPart = mark?.reason ? ` [${mark.reason}]` : '';
    return `${p.name}(codex${mark ? `✗→${formatUntil(mark.until)}${reasonPart}` : '✓'})`;
  }
  // agy
  const gMark = marks.find((m) => m.family === 'gemini');
  const cMark = marks.find((m) => m.family === 'claude');
  const gReason = gMark?.reason ? ` [${gMark.reason}]` : '';
  const cReason = cMark?.reason ? ` [${cMark.reason}]` : '';
  const gStr = gMark ? `gemini✗→${formatUntil(gMark.until)}${gReason}` : 'gemini✓';
  const cStr = cMark ? `claude✗→${formatUntil(cMark.until)}${cReason}` : 'claude✓';
  const otherMarks = marks.filter((m) => m.family !== 'gemini' && m.family !== 'claude');
  const otherStr = otherMarks.map((m) => ` ${m.family}✗→${formatUntil(m.until)}${m.reason ? ` [${m.reason}]` : ''}`).join('');
  const usage = p.usage || [];
  const usageStr = usage.length
    ? ` ${usage.map((u) => `${u.grp.startsWith('Gemini') ? 'gemini' : 'claude'} ${u.window} còn ${u.remainingPct}% (reset ${formatUntil(u.resetAt)})`).join(' · ')}`
    : ' chưa có số liệu';
  const slots = p.slotsTotal ? ` · slots ${p.slotsUsed || 0}/${p.slotsTotal}` : '';
  let res = `${p.name}(${gStr} ${cStr}${otherStr}${usageStr}${slots})`;
  if (p.duplicateWarning) {
    res += '⚠️trùng';
  }
  return res;
}

function formatBestQuotaLine(
  profiles: Array<{ name: string; usage?: Array<{ grp: string; window: string; remainingPct: number }> }>,
  family: 'gemini' | 'claude',
): string {
  const groupPrefix = family === 'gemini' ? 'Gemini' : 'Claude';
  const values = profiles.flatMap((p) => (p.usage || [])
    .filter((u) => u.window === '5h' && (family === 'gemini' ? u.grp.startsWith('Gemini') : !u.grp.startsWith('Gemini')))
    .map((u) => ({ name: p.name, remainingPct: u.remainingPct })));
  if (!values.length) return `Nhiều quota ${groupPrefix} 5h nhất: chưa có số liệu`;
  const best = Math.max(...values.map((v) => v.remainingPct));
  const names = values.filter((v) => v.remainingPct === best).map((v) => v.name);
  return `Nhiều quota ${groupPrefix} 5h nhất: ${names.join(', ')} (còn ${best}%)`;
}

export interface McpServerOptions {
  port?: number;
  token?: string;
  baseUrl?: string;
  tokenPath?: string;
  chatSessionId?: string;
  projectId?: string;
}

/** Tool groups that a session only gets when it can use them. */
export const MCP_TOOL_GROUPS = {
  tracker: ['hub_tracker_sync', 'hub_ticket_decision', 'hub_ticket_triage_input', 'hub_ticket_get', 'hub_ticket_search', 'hub_ticket_create', 'hub_ticket_update', 'hub_daily_report', 'hub_openproject_clone_source', 'hub_timesheet_get', 'hub_timesheet_add'],
  gitea: ['hub_gitea_sync'],
  remoteDeploy: ['hub_remote_deploy'],
  chatPermission: ['permission_prompt'],
} as const;

export interface McpToolsetState {
  /** True when the session belongs to a hub chat (AGENTHUB_CHAT_SESSION_ID is set). */
  hubChat: boolean;
  openProjectSources: number;
  giteaProjects: number;
  remoteDeployProjects: number;
}

/**
 * Names of the tools a session does not need. Every hidden schema is context the model no longer
 * reads on each turn. Groups stay visible while their integration is in use. Setup tools always
 * stay: users configure the hub from any chat, Telegram brain sessions included.
 */
export function hiddenMcpTools(state: McpToolsetState): string[] {
  const hidden: string[] = [];
  if (state.openProjectSources === 0) hidden.push(...MCP_TOOL_GROUPS.tracker);
  if (state.giteaProjects === 0) hidden.push(...MCP_TOOL_GROUPS.gitea);
  if (state.remoteDeployProjects === 0) hidden.push(...MCP_TOOL_GROUPS.remoteDeploy);
  if (!state.hubChat) hidden.push(...MCP_TOOL_GROUPS.chatPermission);
  return hidden;
}

export const MCP_READ_ONLY_TOOLS = [
  'hub_status', 'hub_projects', 'hub_profiles', 'hub_ticket_get', 'hub_ticket_search', 'hub_timesheet_get',
  'hub_batch', 'hub_tasks', 'hub_task', 'hub_task_log', 'hub_wait', 'hub_git', 'hub_claude_usage', 'hub_savings',
  'hub_effective_config', 'hub_presets', 'hub_departments', 'hub_integration_discover',
] as const;

const registeredToolsByServer = new WeakMap<McpServer, Map<string, RegisteredTool>>();

export function createMcpServer(options?: McpServerOptions): McpServer {
  const server = new McpServer({
    name: 'agenthub',
    version: hubVersion(),
  });
  const registeredTools = new Map<string, RegisteredTool>();
  registeredToolsByServer.set(server, registeredTools);
  const registerTool = server.tool.bind(server) as (...args: unknown[]) => RegisteredTool;
  server.tool = ((...args: unknown[]) => {
    const tool = registerTool(...args);
    registeredTools.set(String(args[0]), tool);
    return tool;
  }) as typeof server.tool;

  const getPort = (): number => {
    if (options?.port) return options.port;
    return parseInt(process.env.AGENTHUB_PORT || '7700', 10);
  };

  const getBaseUrl = (): string => {
    if (options?.baseUrl) return options.baseUrl;
    return `http://127.0.0.1:${getPort()}`;
  };

  const getToken = (): string => {
    if (options?.token) return options.token;
    const token = readExistingToken(options?.tokenPath || getTokenPath());
    if (!token) {
      throw new DaemonDownError();
    }
    return token;
  };

  const scopedProject = (): string | undefined => options?.projectId || process.env.AGENTHUB_MCP_PROJECT || undefined;
  const assistantSession = (): boolean => (process.env.AGENTHUB_CHAT_KIND || '') === 'assistant';
  const assertAssistantAllowed = (toolName: string): void => {
    if (assistantSession() && ['hub_review', 'hub_dispatch_batch', 'hub_request_secret'].includes(toolName)) {
      throw new Error(`Trợ lý không được gọi ${toolName}; việc này thuộc về bộ não`);
    }
  };
  const assertSetupWriteAllowed = (toolName: string, dryRun: boolean | undefined): void => {
    if (assistantSession() && dryRun === false) throw new Error(`Trợ lý guarded chỉ được dryRun với ${toolName}`);
  };
  const assertProject = (projectId: string | undefined, action: string): void => {
    const scope = scopedProject();
    if (scope && projectId !== scope) throw new Error(`${action} chỉ được phép trong project "${scope}"`);
  };
  const assertTaskId = (id: string, action: string): void => {
    const scope = scopedProject();
    if (!scope) return;
    const taskId = id.replace('~', '/');
    if (!taskId.startsWith(`${scope}/`)) throw new Error(`${action} chỉ được phép trong project "${scope}"`);
  };

  async function callApi<T>(method: string, apiPath: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const token = getToken();
    const port = getPort();
    const url = `${getBaseUrl()}${apiPath}`;

    let res: Response;
    try {
      const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
      res = await fetch(url, {
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch (err: unknown) {
      const errorObj = err as { code?: string; cause?: { code?: string }; message?: string } | undefined;
      if (
        errorObj?.code === 'ECONNREFUSED' ||
        errorObj?.cause?.code === 'ECONNREFUSED' ||
        errorObj?.message?.includes('fetch failed')
      ) {
        throw new DaemonDownError();
      }
      throw err;
    }

    if (!res.ok) {
      let errBody: { error?: string; message?: string } = {};
      try {
        errBody = (await res.json()) as { error?: string; message?: string };
      } catch {
        // ignore non-json
      }
      throw new Error(errBody.message || res.statusText);
    }

    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  server.tool(
    'permission_prompt',
    'Yêu cầu người dùng duyệt một lần chạy công cụ trong chat safe mode',
    {
      tool_name: z.string(),
      input: z.record(z.unknown()),
    },
    async (args) => {
      try {
        const sessionId = options?.chatSessionId || process.env.AGENTHUB_CHAT_SESSION_ID;
        if (!sessionId) return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: 'Thiếu phiên chat' }) }] };
        const result = await callApi<{ behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown>; message?: string }>(
          'POST', '/api/chat/permissions', { sessionId, tool_name: args.tool_name, input: args.input },
          (Number(process.env.AGENTHUB_PERMISSION_TIMEOUT_SEC) || 600) * 1000 + 30_000,
        );
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: unknown) {
        return { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: err instanceof Error ? err.message : String(err) }) }] };
      }
    },
  );

  // 1. hub_status
  server.tool(
    'hub_status',
    'Xem tổng quan hệ thống AgentHub: số lượng task theo trạng thái, các task đang chạy, và trạng thái hồ sơ',
    {},
    async () => {
      try {
        const data = await callApi<{
          tasks: Record<string, number>;
          waitingReasons?: Record<string, number>;
          running: Array<{
            taskId: string;
            runId: string;
            profileName: string;
            model: string;
            engine: string;
            elapsedMs: number;
            title?: string;
            projectId?: string;
            slug?: string;
            worktreePath?: string | null;
          }>;
          profiles: Array<{
            name: string;
            engine: string;
            enabled: boolean | number;
            duplicateWarning?: boolean;
            quotaMarks?: Array<{ family: string; until: number; reason?: string | null }>;
            usage?: Array<{ grp: string; window: string; remainingPct: number; resetAt: number }>;
            slotsUsed?: number;
            slotsTotal?: number;
          }>;
          quotaCapacity?: QuotaCapacitySnapshot;
        }>('GET', '/api/status');

        const lines: string[] = [];
        const tasks = data.tasks || {};
        const waitingCount = tasks.waiting_quota || 0;
        let waitingSummary = `chờ quota ${waitingCount}`;
        if (waitingCount > 0 && data.waitingReasons) {
          const reasonLabels: Record<string, string> = {
            disk: 'đĩa',
            quota: 'quota',
            slot: 'slot',
            parallel: 'slot',
            department_parallel: 'slot phòng ban',
            load: 'tải máy',
            dependency: 'phụ thuộc',
            profile_busy: 'tài khoản bận',
            no_department_profile: 'thiếu tài khoản phòng ban',
            no_matching_profile: 'thiếu tài khoản phù hợp',
            project_unavailable: 'dự án không truy cập được',
            focus: 'tập trung dự án khác',
          };
          const entries = Object.entries(data.waitingReasons).filter(([, count]) => count > 0);
          if (entries.length === 1) {
            const [reason, count] = entries[0];
            const label = reasonLabels[reason] || reason;
            waitingSummary = `chờ ${label} ${count}`;
          } else if (entries.length > 1) {
            const parts = entries.map(([reason, count]) => `${count} ${reasonLabels[reason] || reason}`);
            waitingSummary = `đang chờ ${waitingCount} (${parts.join(', ')})`;
          }
        }
        lines.push(
          `Đang chạy ${tasks.running || 0}${tasks.checking ? ` · đang kiểm tra ${tasks.checking}` : ''} · chờ review ${tasks.review || 0} · ${waitingSummary} · lỗi ${tasks.failed || 0}`,
        );

        if (data.quotaCapacity) {
          if (data.quotaCapacity.runnable.length === 0) {
            const next = data.quotaCapacity.nextReset;
            const resetStr = next ? ` (sớm nhất: ${next.profileName}/${next.model})` : '';
            lines.push(`🚨 Hết sạch quota ở mọi tài khoản và model — Hệ thống tạm dừng thực thi task${resetStr}`);
          } else {
            const hasMarks = (data.profiles || []).some((p) => (p.quotaMarks || []).length > 0);
            if (hasMarks) {
              const markDetails = (data.profiles || []).flatMap((p) =>
                (p.quotaMarks || []).map((m) => `${p.name}/${m.family} đến ${formatUntil(m.until)}${m.reason ? ` (${m.reason})` : ''}`),
              );
              const markSuffix = markDetails.length > 0 ? ` · Tạm nghỉ: ${markDetails.join(', ')}` : '';
              lines.push(`Quota: Vẫn chạy bằng ${formatRunnableCapacity(data.quotaCapacity)}${markSuffix}`);
            }
          }
        }

        lines.unshift(formatBestQuotaLine(data.profiles || [], 'claude'));
        lines.unshift(formatBestQuotaLine(data.profiles || [], 'gemini'));

        if (data.running && data.running.length > 0) {
          for (const r of data.running) {
            const titlePart = r.title ? ` (${r.title})` : '';
            lines.push(`- ${r.taskId}${titlePart} [running] ${r.model}@${r.profileName} ${formatElapsed(r.elapsedMs)}`);
          }
        }

        if (data.profiles && data.profiles.length > 0) {
          const pSummaries = data.profiles.map((p) => formatProfileSummary(p));
          lines.push(`Hồ sơ: ${pSummaries.join(' ')}`);
        }

        return {
          content: [{ type: 'text', text: lines.join('\n') }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // hub_brain
  server.tool(
    'hub_brain',
    'Cập nhật trạng thái của Claude (bộ não điều phối)',
    {
      activity: z
        .enum([
          'planning',
          'dispatching',
          'reviewing',
          'merging',
          'deploying',
          'waiting',
          'idle',
          'talking',
        ])
        .describe(
          'Hoạt động hiện tại của Claude (planning, dispatching, reviewing, merging, deploying, waiting, idle, talking)',
        ),
      detail: z.string().max(300).describe('Chi tiết hoạt động (tối đa 300 ký tự)'),
      taskId: z.string().optional().describe('ID của task liên quan nếu có'),
    },
    async (args) => {
      try {
        const res = await callApi<{
          activity: string;
          detail: string;
          taskId?: string | null;
          updatedAt: string;
          stale: boolean;
        }>('PUT', '/api/brain', {
          activity: args.activity,
          detail: args.detail,
          taskId: args.taskId || null,
        });

        return {
          content: [
            {
              type: 'text',
              text: `✓ Đã cập nhật trạng thái Claude: [${res.activity}] ${res.detail}${res.taskId ? ` (task: ${res.taskId})` : ''}`,
            },
          ],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 2. hub_projects
  server.tool(
    'hub_notify',
    'Bộ não nhắn thông báo cho người dùng qua Telegram và dashboard',
    {
      text: z.string().min(1).max(4000),
      level: z.enum(['info', 'decision', 'incident']).default('info'),
    },
    async (args) => {
      try {
        const res = await callApi<{ text: string; level: string }>('POST', '/api/brain/notify', args);
        return { content: [{ type: 'text', text: `✓ Đã gửi thông báo (${res.level})` }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 2. hub_projects
  server.tool(
    'hub_projects',
    'Xem danh sách các project đã đăng ký trong AgentHub',
    {},
    async () => {
      try {
        const projects = await callApi<
          Array<{
            id: string;
            name: string;
            path: string;
            defaultBranch?: string;
            maxParallel: number;
          }>
        >('GET', '/api/projects');

        const visibleProjects = scopedProject() ? projects.filter((project) => project.id === scopedProject()) : projects;
        if (visibleProjects.length === 0) {
          return { content: [{ type: 'text', text: 'Chưa có project nào được đăng ký.' }] };
        }
        const lines = [`Projects (${visibleProjects.length}):`];
        for (const p of visibleProjects) {
          lines.push(
            `- ${p.id} (${p.name}): ${p.path} (defaultBranch: ${p.defaultBranch || 'main'}, maxParallel: ${p.maxParallel})`,
          );
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 3. hub_register_project
  server.tool(
    'hub_register_project',
    'Đăng ký project mới vào AgentHub',
    {
      name: z.string().describe('Tên project'),
      path: z.string().describe('Đường dẫn git repository của project'),
      defaultBranch: z.string().optional().describe('Nhánh mặc định (mặc định: main)'),
      envTemplate: z.string().optional().describe('JSON template biến môi trường theo task nếu có'),
      maxParallel: z.number().int().positive().optional().describe('Số task chạy đồng thời tối đa (mặc định: 3)'),
    },
    async (args) => {
      try {
        if (scopedProject()) throw new Error(`hub_register_project không được phép từ brain của project "${scopedProject()}"`);
        let envTemplateObj: unknown = undefined;
        if (args.envTemplate) {
          try {
            envTemplateObj = JSON.parse(args.envTemplate);
          } catch {
            envTemplateObj = args.envTemplate;
          }
        }
        const res = await callApi<{ id: string; name: string; path: string }>('POST', '/api/projects', {
          name: args.name,
          path: args.path,
          defaultBranch: args.defaultBranch,
          envTemplate: envTemplateObj,
          maxParallel: args.maxParallel,
        });
        return {
          content: [
            { type: 'text', text: `✓ Đã đăng ký project "${res.name}" (id: ${res.id}) tại ${res.path}` },
          ],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  server.tool(
    'hub_knowledge',
    'Quản lý sổ kiến thức của project (list/add/update/delete)',
    {
      action: z.enum(['list', 'add', 'update', 'delete']),
      project: z.string().min(1),
      id: z.number().int().positive().optional(),
      content: z.string().min(1).optional(),
      taskId: z.string().optional(),
      pinned: z.boolean().optional(),
    },
    async (args) => {
      try {
        const base = `/api/projects/${encodeURIComponent(args.project)}/knowledge`;
        if (args.action === 'list') {
          const entries = await callApi<Array<{ id: number; taskId: string; content: string; pinned: number }>>('GET', base);
          return { content: [{ type: 'text', text: entries.length ? entries.map((e) => `- [${e.pinned ? 'ghim' : 'mới'}] #${e.id} (${e.taskId}): ${e.content}`).join('\n') : 'Sổ kiến thức đang trống.' }] };
        }
        if (!args.id && args.action !== 'add') throw new Error('id là bắt buộc');
        if (args.action === 'add') {
          const entry = await callApi<{ id: number }>('POST', base, { content: args.content, taskId: args.taskId, pinned: args.pinned });
          return { content: [{ type: 'text', text: `✓ Đã thêm mục kiến thức #${entry.id}.` }] };
        }
        if (args.action === 'update') {
          await callApi('PATCH', `${base}/${args.id}`, { content: args.content, pinned: args.pinned });
          return { content: [{ type: 'text', text: `✓ Đã cập nhật mục kiến thức #${args.id}.` }] };
        }
        await callApi('DELETE', `${base}/${args.id}`);
        return { content: [{ type: 'text', text: `✓ Đã xoá mục kiến thức #${args.id}.` }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 4. hub_profiles
  server.tool(
    'hub_profiles',
    'Xem danh sách tài khoản hồ sơ, quota marks, và cảnh báo trùng email',
    {},
    async () => {
      try {
        const profiles = await callApi<
          Array<{
            name: string;
            engine: string;
            enabled: boolean | number;
            email?: string | null;
            busy?: boolean;
            duplicateWarning?: boolean;
            quotaMarks?: Array<{ family: string; until: number; reason?: string | null }>;
            usage?: Array<{ grp: string; window: string; remainingPct: number; resetAt: number }>;
            authState?: string | null;
            authMessage?: string | null;
            verifyUrl?: string | null;
          }>
        >('GET', '/api/profiles');

        if (profiles.length === 0) {
          return { content: [{ type: 'text', text: 'Chưa có hồ sơ nào.' }] };
        }
        const lines = [
          formatBestQuotaLine(profiles, 'gemini'),
          formatBestQuotaLine(profiles, 'claude'),
          `Hồ sơ (${profiles.length}):`,
        ];
        for (const p of profiles) {
          const dupeStr = p.duplicateWarning ? ' ⚠️ (trùng email)' : '';
          const marks = (p.quotaMarks || []).map((m) => `${m.family} đến ${formatUntil(m.until)}${m.reason ? ` (${m.reason})` : ''}`);
          const marksStr = marks.length ? ` [Quota: ${marks.join(', ')}]` : '';
          let authStr = '';
          if (p.authState === 'needs_verification') {
            authStr = ` [Cần xác minh${p.verifyUrl ? `: ${p.verifyUrl}` : ''}]`;
          } else if (p.authState === 'not_logged_in') {
            authStr = ' [Chưa đăng nhập]';
          } else if (p.authState === 'error') {
            authStr = ` [Lỗi xác thực${p.authMessage ? `: ${p.authMessage}` : ''}]`;
          }
          lines.push(`- ${p.name} [${p.engine}]: ${formatProfileSummary(p)}${authStr}${marksStr}${dupeStr}`);
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 5. hub_create_task
  server.tool(
    'hub_tracker_sync',
    'Chạy ngay một lượt đồng bộ ticket OpenProject cho một nguồn',
    { sourceId: z.string().min(1) },
    async (args) => {
      try {
        const result = await callApi<{ imported: number; comments: number }>('POST', `/api/integrations/openproject/sources/${encodeURIComponent(args.sourceId)}/sync`);
        return { content: [{ type: 'text', text: `✓ Đã đồng bộ nguồn ${args.sourceId}: ${result.imported} task mới, ${result.comments} comment.` }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  server.tool(
    'hub_ticket_decision',
    'Quyết định ticket OpenProject sau khi triage: làm, chia, hỏi tester, bỏ qua hoặc tự làm',
    {
      sourceId: z.string().min(1),
      wpId: z.number().int().positive(),
      action: z.enum(['do', 'split', 'ask', 'skip', 'manual']),
      note: z.string().optional(),
    },
    async (args) => {
      try {
        const result = await callApi<{ action: string; taskIds: string[] }>('POST', `/api/tracker/${encodeURIComponent(args.sourceId)}/${args.wpId}/decision`, { action: args.action, note: args.note });
        return { content: [{ type: 'text', text: `✓ Đã quyết định ${result.action}; task: ${result.taskIds.join(', ') || 'không tạo task'}` }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_ticket_triage_input',
    'Gửi thêm thông tin tester cho lượt phân tích triage OpenProject',
    { sourceId: z.string().min(1), wpId: z.number().int().positive(), content: z.string().min(1) },
    async (args) => {
      try {
        const result = await callApi<{ taskId: string }>('POST', `/api/tracker/${encodeURIComponent(args.sourceId)}/${args.wpId}/input`, { content: args.content });
        return { content: [{ type: 'text', text: `✓ Đã tạo lượt triage bổ sung: ${result.taskId}` }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_ticket_get',
    'Đọc thông tin một ticket OpenProject trước khi cập nhật',
    {
      sourceId: z.string().min(1),
      wp: z.union([z.number().int().positive(), z.string().trim().min(1)]).describe('Mã hiển thị, ví dụ SIE-27, hoặc id số'),
    },
    async (args) => {
      try {
        const result = await callApi<{ subject: string; status: string; parent: string | null; assignee: string | null; url: string }>(
          'GET',
          `/api/integrations/openproject/sources/${encodeURIComponent(args.sourceId)}/work-packages/${encodeURIComponent(String(args.wp))}`,
        );
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_ticket_search',
    'Tìm ticket OpenProject trong toàn bộ project, kể cả ticket đã đóng hoặc của người khác',
    { sourceId: z.string().min(1), query: z.string().optional(), status: z.string().optional(), assignee: z.string().optional() },
    async (args) => {
      try {
        const params = new URLSearchParams();
        if (args.query) params.set('q', args.query);
        if (args.status) params.set('status', args.status);
        if (args.assignee) params.set('assignee', args.assignee);
        const result = await callApi<unknown[]>('GET', `/api/integrations/openproject/sources/${encodeURIComponent(args.sourceId)}/tickets?${params}`);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_ticket_create',
    'Tạo ticket OpenProject độc lập, không tạo task nháp trong AgentHub',
    { sourceId: z.string().min(1), subject: z.string().min(1), description: z.string().optional(), parent: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional(), status: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional(), type: z.number().int().positive().optional(), assigneeMe: z.boolean().optional(), taskId: z.string().optional().describe('Task AgentHub có sẵn để liên kết') },
    async (args) => {
      try {
        const { sourceId, ...body } = args;
        const result = await callApi<unknown>('POST', `/api/integrations/openproject/sources/${encodeURIComponent(sourceId)}/tickets`, body);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_ticket_update',
    'Cập nhật trạng thái, ticket cha hoặc comment của ticket OpenProject',
    {
      sourceId: z.string().min(1),
      wp: z.union([z.number().int().positive(), z.string().trim().min(1)]).describe('Mã hiển thị, ví dụ SIE-27, hoặc id số'),
      status: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional(),
      parent: z.union([z.number().int().positive(), z.string().trim().min(1)]).nullable().optional(),
      comment: z.string().min(1).optional(),
    },
    async (args) => {
      try {
        const { sourceId, wp, ...body } = args;
        const result = await callApi<{ id: number; displayId: string; status: string; parent: string | null; url: string }>(
          'POST',
          `/api/integrations/openproject/sources/${encodeURIComponent(sourceId)}/work-packages/${encodeURIComponent(String(wp))}/update`,
          body,
        );
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_daily_report',
    'Tạo ngay báo cáo ngày OpenProject cho một nguồn',
    {
      sourceId: z.string().min(1).describe('ID của nguồn OpenProject'),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Ngày báo cáo dạng YYYY-MM-DD (mặc định hôm nay)'),
    },
    async (args) => {
      try {
        const query = args.date ? `?date=${encodeURIComponent(args.date)}` : '';
        const result = await callApi<{ ok: boolean; path: string; content: string }>(
          'POST',
          `/api/integrations/openproject/sources/${encodeURIComponent(args.sourceId)}/daily-report${query}`,
        );
        return {
          content: [
            {
              type: 'text',
              text: `✓ Đã tạo báo cáo ngày cho nguồn ${args.sourceId} (${result.path}):\n\n${result.content}`,
            },
          ],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  server.tool(
    'hub_openproject_clone_source',
    'Nhân bản nguồn OpenProject: sao chép toàn bộ cấu hình và API key, đổi project. timesheet tự tắt để tránh ghi trùng giờ.',
    {
      sourceId: z.string().min(1).describe('ID của nguồn gốc cần nhân bản'),
      project: z.string().min(1).describe('Mã dự án OP mới (project identifier)'),
      id: z.string().regex(/^[a-z0-9-]+$/).optional().describe('ID cho nguồn mới (mặc định openproject-<timestamp>)'),
    },
    async (args) => {
      try {
        const result = await callApi<Record<string, unknown>>(
          'POST',
          `/api/integrations/openproject/sources/${encodeURIComponent(args.sourceId)}/clone`,
          { project: args.project, ...(args.id ? { id: args.id } : {}) },
        );
        return {
          content: [
            {
              type: 'text',
              text: `✓ Đã nhân bản nguồn ${args.sourceId} → ${result['id']} (project: ${result['project']}). timesheet đã tắt. API key đã sao chép.`,
            },
          ],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  server.tool('hub_timesheet_get', 'Xem bảng giờ OpenProject đã hợp nhất theo ngày', { sourceId: z.string().optional(), date: z.string().optional() }, async ({ sourceId, date }) => {
    try {
      const query = new URLSearchParams(); if (sourceId) query.set('sourceId', sourceId); if (date) query.set('date', date);
      return { content: [{ type: 'text', text: JSON.stringify(await callApi('GET', `/api/timesheet?${query}`)) }] };
    } catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_timesheet_add', 'Thêm một việc thủ công vào bảng giờ OpenProject', {
    sourceId: z.string().optional(), date: z.string().optional(), ticket: z.string().optional(),
    createTicket: z.object({ subject: z.string(), parent: z.union([z.string(), z.number()]).optional() }).optional(),
    description: z.string().min(1), activeHours: z.number().finite().min(0).max(24), waitHours: z.number().finite().min(0).max(24).optional(), level: z.enum(['easy', 'hard']).optional(), pinned: z.boolean().optional(),
  }, async (args) => {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await callApi('POST', '/api/timesheet/manual', { ...args, sourceId: args.sourceId, date: args.date || formatYYYYMMDD(new Date()) })) }] };
    } catch (err: unknown) { return handleError(err); }
  });

  server.tool(
    'hub_create_task',
    'Tạo task mới trong AgentHub. Nếu start=true thì đưa thẳng vào hàng đợi (queued). Hỗ trợ createTicket: { sourceId } để tạo ticket OpenProject đi kèm task (nếu client MCP hiển thị schema cũ chưa thấy createTicket thì server vẫn nhận bình thường).',
    {
      project: z.string().describe('ID của project'),
      slug: z.string().describe('Slug định danh task'),
      title: z.string().describe('Tiêu đề task'),
      body: z.string().describe('Đề bài task dạng markdown'),
      level: z.enum(['easy', 'hard']).optional().describe('Độ khó của task (easy hoặc hard)'),
      dependsOn: z.array(z.string()).optional().describe('Danh sách ID các task phụ thuộc'),
      baseRef: z.string().optional().describe('Git base ref'),
      branch: z.string().optional().describe('Git branch cho task'),
      modelChain: z.array(z.string()).optional().describe('Chuỗi model chỉ định'),
      start: z.boolean().optional().describe('Đưa thẳng vào hàng đợi để chạy ngay'),
      goal: z.string().optional().describe('Mục tiêu người dùng của nhóm task'),
      createTicket: z.object({ sourceId: z.string().min(1).optional().describe('ID nguồn OpenProject; nếu bỏ trống dùng nguồn primary của project') }).optional().describe('Tạo ticket OpenProject đi kèm task (server hỗ trợ đầy đủ)'),
    },
    async (args) => {
      try {
        assertProject(args.project, 'Tạo task');
        const res = await callApi<{ id: string; status: string; title: string }>('POST', '/api/tasks', {
          ...args,
          fromClaude: true,
          sessionId: options?.chatSessionId || process.env.AGENTHUB_CHAT_SESSION_ID,
        });
        try {
          await callApi('PUT', '/api/brain', {
            activity: 'dispatching',
            detail: `dispatching ${args.slug}`,
            taskId: res.id,
          });
        } catch {
          // ignore brain update failure
        }
        return {
          content: [{ type: 'text', text: `✓ Đã tạo task "${res.id}" [${res.status}]: ${res.title}` }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // hub_update_task
  server.tool(
    'hub_update_task',
    'Cập nhật modelChain, dependsOn, level, title, body hoặc appendBody của task chưa chạy (draft, queued, waiting_quota, failed)',
    {
      id: z.string().describe('ID của task cần sửa (dạng project/slug hoặc project~slug)'),
      title: z.string().optional().describe('Tiêu đề mới của task'),
      body: z.string().optional().describe('Nội dung đề bài mới dạng markdown'),
      appendBody: z.string().optional().describe('Nội dung bổ sung nối vào cuối body'),
      level: z.enum(['easy', 'hard']).optional().describe('Độ khó của task (easy hoặc hard)'),
      dependsOn: z.array(z.string()).optional().describe('Danh sách ID các task phụ thuộc'),
      modelChain: z.array(z.string()).optional().describe('Chuỗi model chỉ định'),
    },
    async (args) => {
      try {
        if (assistantSession()) {
          const current = await callApi<{ status: string }>('GET', `/api/tasks/${toRouteId(args.id)}`);
          if (current.status !== 'draft' && current.status !== 'queued') throw new Error('Trợ lý chỉ được cập nhật task ở trạng thái draft hoặc queued');
        }
        assertTaskId(args.id, 'Cập nhật task');
        const { id, ...payload } = args;
        const routeId = toRouteId(id);
        const res = await callApi<{ id: string; status: string; title: string }>('PATCH', `/api/tasks/${routeId}`, payload);
        return {
          content: [{ type: 'text', text: `✓ Đã cập nhật task "${res.id}" [${res.status}]: ${res.title}` }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // hub_create_batch
  server.tool(
    'hub_create_batch',
    'Tạo đợt task mới (batch). Dùng cho mọi kế hoạch có từ 2 task liên quan; có thể giao ngay bằng dispatch=true khi không cần duyệt.',
    {
      project: z.string().describe('ID của project'),
      title: z.string().describe('Tiêu đề của đợt lên kế hoạch'),
      goal: z.string().optional().describe('Mục tiêu tổng quát của đợt'),
      dispatch: z.boolean().optional().describe('Giao ngay sau khi tạo, vẫn kiểm tra vòng phụ thuộc'),
      tasks: z
        .array(
          z.object({
            slug: z.string().describe('Slug định danh task'),
            title: z.string().describe('Tiêu đề task'),
            body: z.string().optional().describe('Đề bài task dạng markdown'),
            level: z.enum(['easy', 'hard']).optional().describe('Độ khó của task (easy hoặc hard)'),
            modelChain: z.array(z.string()).optional().describe('Chuỗi model chỉ định'),
            dependsOn: z.array(z.string()).optional().describe('Danh sách ID hoặc slug task phụ thuộc trong cùng đợt'),
          }),
        )
        .min(1)
        .describe('Danh sách task trong đợt'),
    },
    async (args) => {
      try {
        assertAssistantAllowed('hub_create_batch');
        assertProject(args.project, 'Tạo batch');
        const res = await callApi<{
          id: string;
          projectId: string;
          title: string;
          goal?: string;
          status: string;
          tasks: Array<{ id: string; slug: string; title: string; status: string; dependsOn: string | string[] }>;
        }>('POST', '/api/batches', {
          ...args,
          dispatch: assistantSession() ? false : args.dispatch,
          createdBy: assistantSession() ? 'assistant' : 'claude',
          sessionId: options?.chatSessionId || process.env.AGENTHUB_CHAT_SESSION_ID,
        });

        const taskLines = res.tasks
          .map((t) => `  - ${t.id} [${t.status}]: ${t.title}`)
          .join('\n');
        return {
          content: [
            {
              type: 'text',
              text: `✓ Đã tạo đợt "${res.id}" [${res.status}]: "${res.title}" gồm ${res.tasks.length} task${res.status === 'draft' ? ' (chờ duyệt)' : ' (đã giao)'}:\n${taskLines}`,
            },
          ],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // hub_batch
  server.tool(
    'hub_batch',
    'Xem thông tin chi tiết và danh sách task của một đợt (batch)',
    {
      id: z.string().describe('ID của đợt (batchId)'),
    },
    async (args) => {
      try {
        const res = await callApi<{
          id: string;
          projectId: string;
          title: string;
          goal?: string | null;
          status: string;
          createdBy?: string | null;
          createdAt: string;
          tasks: Array<{ id: string; slug: string; title: string; status: string; level: string; dependsOn: string | string[] }>;
        }>('GET', `/api/batches/${encodeURIComponent(args.id)}`);

        const goalStr = res.goal ? `\nMục tiêu: ${res.goal}` : '';
        const taskLines = res.tasks.length
          ? res.tasks
              .map((t) => {
                const deps = Array.isArray(t.dependsOn)
                  ? t.dependsOn.join(', ')
                  : typeof t.dependsOn === 'string'
                  ? t.dependsOn
                  : '';
                return `  - ${t.id} [${t.status}] (${t.level})${deps ? ` phụ thuộc: [${deps}]` : ''}: ${t.title}`;
              })
              .join('\n')
          : '  (chưa có task)';

        return {
          content: [
            {
              type: 'text',
              text: `Đợt: ${res.title} (${res.id}) [${res.status}] · Project: ${res.projectId}${goalStr}\nDanh sách task (${res.tasks.length}):\n${taskLines}`,
            },
          ],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // hub_dispatch_batch
  server.tool(
    'hub_dispatch_batch',
    'Giao cả đợt task (chuyển mọi draft sang queued sau khi kiểm tra không có vòng phụ thuộc)',
    {
      id: z.string().describe('ID của đợt (batchId)'),
    },
    async (args) => {
      try {
        assertAssistantAllowed('hub_dispatch_batch');
        const scope = scopedProject();
        const batch = await callApi<{ projectId: string }>('GET', `/api/batches/${encodeURIComponent(args.id)}`);
        if (scope && batch.projectId !== scope) throw new Error(`Giao batch chỉ được phép trong project "${scope}"`);
        const res = await callApi<{
          ok: boolean;
          batchId: string;
          dispatchedCount: number;
        }>('POST', `/api/batches/${encodeURIComponent(args.id)}/dispatch`);

        return {
          content: [
            {
              type: 'text',
              text: `✓ Đã giao đợt "${res.batchId}": ${res.dispatchedCount} task đã được chuyển sang hàng đợi (queued)`,
            },
          ],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 6. hub_tasks
  server.tool(
    'hub_tasks',
    'Xem danh sách tasks, có thể lọc theo project hoặc status',
    {
      project: z.string().optional().describe('Lọc theo project ID'),
      status: z.string().optional().describe('Lọc theo trạng thái task'),
    },
    async (args) => {
      try {
        const params = new URLSearchParams();
        if (args.project) params.set('project', args.project);
        else if (scopedProject()) params.set('project', scopedProject()!);
        if (args.status) params.set('status', args.status);
        const query = params.toString() ? `?${params.toString()}` : '';
        const tasks = await callApi<
          Array<{
            id: string;
            title: string;
            status: string;
            level: string;
            attempt: number;
            reviewerEscalated?: number;
            reviewRound?: number;
            reviewMaxRounds?: number;
            waitReason?: string | null;
            dependencyWaitReason?: string | null;
          }>
        >('GET', `/api/tasks${query}`);

        tasks.sort((a, b) => Number(Boolean(b.reviewerEscalated)) - Number(Boolean(a.reviewerEscalated)));

        if (tasks.length === 0) {
          return { content: [{ type: 'text', text: 'Không có task nào phù hợp.' }] };
        }
        const lines = [`Tasks (${tasks.length}):`];
        for (const t of tasks) {
          const round = t.reviewRound && t.reviewMaxRounds ? `, Vòng duyệt ${t.reviewRound}/${t.reviewMaxRounds}` : '';
          const waiting = t.waitReason ? ` [chờ: ${t.waitReason === 'dependency' ? (t.dependencyWaitReason || 'task phụ thuộc') : t.waitReason}]` : '';
          lines.push(`- [${t.status}] ${t.id} - ${t.title} (level: ${t.level}, attempt: ${t.attempt}${round})${waiting}`);
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 7. hub_task
  server.tool(
    'hub_task',
    'Xem chi tiết task: trạng thái, các run, báo cáo DONE, danh sách commit, và worktreePath để review',
    {
      id: z.string().describe('ID của task (dạng project/slug hoặc project~slug)'),
    },
    async (args) => {
      try {
        assertTaskId(args.id, 'Xem task');
        const routeId = toRouteId(args.id);
        const data = await callApi<{
          task: {
            id: string;
            title: string;
            status: string;
            level: string;
            attempt: number;
            branch?: string | null;
            worktreePath?: string | null;
            baseRef?: string | null;
            dependsOn?: string[];
            reviewRound?: number;
            reviewMaxRounds?: number;
          };
          runs: Array<{
            id: string;
            attempt: number;
            outcome?: string | null;
            reason?: string | null;
            model: string;
            profileName: string;
            durationMs?: number | null;
            startedAt?: string | null;
            endedAt?: string | null;
          }>;
          commits: string[];
          doneReport?: string | null;
          blockedReason?: string | null;
          checks?: Array<{ name: string; ok: boolean; exitCode: number | null }>;
          postDoneArtifacts?: string[];
        }>('GET', `/api/tasks/${routeId}`);

        const obj = data as Record<string, unknown>;
        const t = (obj.task || obj) as Record<string, unknown>;
        const runs = (obj.runs || []) as Array<Record<string, unknown>>;
        const commits = (obj.commits || []) as string[];
        const doneReport = (obj.doneReport || obj.doneContent) as string | undefined;
        const blockedReason = (obj.blockedReason || obj.blockedContent) as string | undefined;
        const checks = (obj.checks || []) as Array<{ name: string; ok: boolean; exitCode: number | null }>;

        const depsStr = Array.isArray(t.dependsOn)
          ? (t.dependsOn.length > 0 ? t.dependsOn.join(', ') : '(không có)')
          : (t.dependsOn && t.dependsOn !== '[]' ? String(t.dependsOn) : '(không có)');

        const lines: string[] = [
          `Task: ${t.id} [${t.status}]`,
          `Tiêu đề: ${t.title}`,
          `Level: ${t.level} | Lượt chạy: ${typeof t.runCount === 'number' ? t.runCount : runs.length}`,
          ...(typeof t.reviewRound === 'number' && typeof t.reviewMaxRounds === 'number' ? [`Vòng duyệt: ${t.reviewRound}/${t.reviewMaxRounds}`] : []),
          ...(t.waitReason ? [`Lý do chờ: ${t.waitReason === 'dependency' ? (t.dependencyWaitReason || obj.dependencyWaitReason || 'chờ task phụ thuộc') : t.waitReason}`] : []),
          `Branch: ${t.branch || '(chưa tạo)'}`,
          `Worktree: ${t.worktreePath || '(chưa tạo)'}`,
          `Base ref: ${t.baseRef || '(mặc định)'}`,
          `Phụ thuộc: ${depsStr}`,
          '',
          `Các lượt chạy (${runs.length}):`,
        ];

        if (runs.length === 0) {
          lines.push('  (chưa có)');
        } else {
          runs.forEach((r, index) => {
            const dur = formatRunDuration(r);
            const outcome = r.reason === 'stalled' ? 'kẹt (stalled)' : (r.outcome || 'running');
            const reasonPart = r.reason && r.reason !== 'stalled' ? ` - lý do: ${r.reason}` : '';
            lines.push(`  - Run #${typeof r.attempt === 'number' ? r.attempt : index + 1} [${outcome}]: model=${r.model} profile=${r.profileName} (${dur})${reasonPart}`);
          });
        }

        lines.push('', `Danh sách commit (${commits.length}):`);
        if (commits.length === 0) {
          lines.push('  (chưa có commit)');
        } else {
          for (const c of commits) {
            lines.push(`  - ${c}`);
          }
        }

        if (doneReport) {
          lines.push('', '--- Báo cáo DONE ---', doneReport);
        }
        if (blockedReason) {
          lines.push('', '--- Lý do BLOCKED ---', blockedReason);
        }

        if (checks.length > 0) {
          lines.push('', `Checks: ${checks.map((check) => `${check.ok ? '✓' : '✗'}${check.name}${!check.ok && check.exitCode != null ? `(${check.exitCode})` : ''}`).join(' ')}`);
        }

        const artifacts = (obj.postDoneArtifacts || []) as string[];
        if (artifacts.length > 0) {
          lines.push('', 'Kết quả postDone:');
          for (const art of artifacts) {
            lines.push(`  - ${art}`);
          }
        }

        lines.push(
          '',
          `Review: đọc diff bằng \`git -C ${t.worktreePath || '<worktree>'} diff ${t.baseRef || 'main'}...HEAD\``,
        );

        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 8. hub_task_log
  server.tool(
    'hub_task_log',
    'Xem log của task (mặc định lấy run mới nhất, tail KB)',
    {
      id: z.string().describe('ID của task'),
      tail: z.number().int().positive().optional().describe('Số KB cuối (tối đa 512, mặc định 100)'),
      run: z.number().int().positive().optional().describe('Số thứ tự run (attempt) cụ thể'),
    },
    async (args) => {
      try {
        assertTaskId(args.id, 'Đọc log task');
        const routeId = toRouteId(args.id);
        const params = new URLSearchParams();
        if (args.tail) params.set('tail', String(args.tail));
        if (args.run) params.set('run', String(args.run));
        const query = params.toString() ? `?${params.toString()}` : '';
        const text = await callApi<string>('GET', `/api/tasks/${routeId}/log${query}`);
        return {
          content: [{ type: 'text', text: text || '(log trống)' }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 9. hub_review
  server.tool(
    'hub_review',
    'Gửi kết quả review cho task: approved để hoàn tất, hoặc changes_requested để yêu cầu sửa tiếp',
    {
      id: z.string().describe('ID của task'),
      verdict: z.enum(['approved', 'changes_requested']).describe('Kết quả review'),
      feedback: z.string().optional().describe('Góp ý hoặc yêu cầu sửa (bắt buộc khi verdict là changes_requested)'),
      merge: z.boolean().optional().describe('Khi approved, merge vào worktree tích hợp đã cấu hình. Bỏ trống = theo cài đặt tự merge của project'),
      source: z
        .enum(['content', 'operational'])
        .optional()
        .describe('Phân loại review: "content" (mặc định) cho đánh giá chất lượng mã nguồn; "operational" cho yêu cầu gỡ xung đột merge conflict hoặc các vấn đề vận hành/hạ tầng (không tính vào giới hạn vòng review)'),
    },
    async (args) => {
      try {
        assertAssistantAllowed('hub_review');
        assertTaskId(args.id, 'Duyệt task');
        const routeId = toRouteId(args.id);
        await callApi('POST', `/api/tasks/${routeId}/review`, {
          verdict: args.verdict,
          feedback: args.feedback,
          merge: args.merge,
          source: args.source,
          by: 'claude-review',
        });
        try {
          await callApi('PUT', '/api/brain', {
            activity: 'reviewing',
            detail: `reviewing ${args.id}`,
            taskId: args.id,
          });
        } catch {
          // ignore brain update failure
        }
        return {
          content: [{
            type: 'text',
            text: `✓ Đã review task "${args.id}": ${args.verdict}${args.feedback ? `\nFeedback: ${args.feedback}` : ''}`,
          }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 10. hub_retry
  server.tool(
    'hub_retry',
    'Chạy lại task bị failed hoặc blocked. Đặt checksOnly: true để chỉ chạy lại checks (vd: post-done) sau khi sửa tay trên nhánh.',
    {
      id: z.string().describe('ID của task'),
      note: z.string().optional().describe('Ghi chú cho lượt chạy lại'),
      checksOnly: z.boolean().optional().describe('Chỉ chạy lại checks (vd: post-done) sau khi sửa tay trên nhánh, không chạy lại worker'),
      onlyNames: z.array(z.string()).optional().describe('Danh sách check cần chạy lại khi dùng checksOnly'),
    },
    async (args) => {
      try {
        assertTaskId(args.id, 'Retry task');
        const routeId = toRouteId(args.id);
        const result = await callApi<Record<string, unknown>>('POST', `/api/tasks/${routeId}/retry`, {
          note: args.note,
          checksOnly: args.checksOnly,
          onlyNames: args.onlyNames,
        });
        const task = (result.task || result) as Record<string, unknown>;
        return {
          content: [{ type: 'text', text: `✓ Đã retry task "${args.id}" (trạng thái: [${task.status || 'unknown'}])` }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 10b. hub_rerun_checks
  server.tool(
    'hub_rerun_checks',
    'Chạy lại checks (vd: post-done hoặc toàn bộ checks) cho task sau khi sửa tay trên nhánh. Nếu pass, task sẽ chuyển done và mở khoá các task phụ thuộc.',
    {
      id: z.string().describe('ID của task'),
      onlyNames: z.array(z.string()).optional().describe('Danh sách tên check cần chạy lại (vd: ["post-done"]). Để trống để chạy tất cả checks.'),
    },
    async (args) => {
      try {
        assertTaskId(args.id, 'Chạy lại checks');
        const routeId = toRouteId(args.id);
        const data = await callApi<{
          passed: boolean;
          failed: string[];
          allPassed: boolean;
          taskStatus?: string;
          results: Array<{ name: string; ok: boolean; exitCode: number | null; outputTail: string }>;
        }>('POST', `/api/tasks/${routeId}/checks/rerun`, { onlyNames: args.onlyNames });
        const lines: string[] = [
          `Kết quả chạy lại checks cho "${args.id}": ${data.allPassed ? '✓ TẤT CẢ PASS' : '✗ CÓ CHECK THẤT BẠI'}`,
          `Trạng thái task: [${data.taskStatus || 'unknown'}]`,
          '',
          ...data.results.map((r) => `  ${r.ok ? '✓' : '✗'} ${r.name}${!r.ok && r.exitCode != null ? ` (exit: ${r.exitCode})` : ''}`),
        ];
        if (data.allPassed) {
          lines.push('', 'Task đã chuyển trạng thái [done] và mở khoá các task phụ thuộc.');
        } else {
          lines.push('', `Các check thất bại: ${data.failed.join(', ')}`);
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 11. hub_cancel
  server.tool(
    'hub_cancel',
    'Hủy một task đang chạy hoặc trong hàng đợi',
    {
      id: z.string().describe('ID của task'),
    },
    async (args) => {
      try {
        assertTaskId(args.id, 'Huỷ task');
        const routeId = toRouteId(args.id);
        await callApi('POST', `/api/tasks/${routeId}/cancel`);
        return {
          content: [{ type: 'text', text: `✓ Đã hủy task "${args.id}"` }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 12. hub_mark_quota
  server.tool(
    'hub_mark_quota',
    'Đánh dấu quota cho một hồ sơ',
    {
      profile: z.string().describe('Tên hồ sơ'),
      family: z.string().describe('Họ model (gemini, claude, codex)'),
      seconds: z.number().int().positive().optional().describe('Thời gian hiệu lực tính bằng giây'),
      reason: z.string().optional().describe('Lý do đánh dấu quota'),
    },
    async (args) => {
      try {
        await callApi('POST', `/api/profiles/${args.profile}/quota`, {
          family: args.family,
          seconds: args.seconds,
          reason: args.reason,
        });
        return {
          content: [{
            type: 'text',
            text: `✓ Đã đánh dấu quota cho profile "${args.profile}" họ ${args.family}${args.seconds ? ` trong ${args.seconds}s` : ''}`,
          }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 13. hub_wait
  const waitSchema = {
      ids: z.array(z.string()).optional().describe('Danh sách task ID cần chờ (nếu để trống, chờ task bất kỳ)'),
      timeoutSec: z.number().int().positive().optional().describe('Thời gian chờ tối đa bằng giây (mặc định 600, tối đa 1800)'),
      mode: z.enum(['any', 'all']).optional().describe('any: trả về khi một task đổi trạng thái (mặc định); all: chờ đủ mọi task trong ids'),
    };
  const waitForTasks = async (args: { ids?: string[]; timeoutSec?: number; mode?: 'any' | 'all' }): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> => {
      try {
        const timeoutSec = Math.min(Math.max(1, args.timeoutSec ?? 600), 1800);
        const targetIds = args.ids && args.ids.length > 0 ? [...new Set(args.ids.map(toTaskId))] : undefined;
        const mode: 'any' | 'all' = targetIds && args.mode === 'all' ? 'all' : 'any';
        const startedAt = Date.now();
        /** Task id → the status it reached while we waited (or already had). */
        const reached = new Map<string, string>();

        const terminalStatuses = new Set(['review', 'blocked', 'failed', 'waiting_quota', 'done']);
        const isWaitable = (task: Record<string, unknown>): boolean => {
          if (String(task.status) !== 'review') return terminalStatuses.has(String(task.status));
          const chain = Array.isArray(task.reviewChain) ? task.reviewChain as Array<{ mode?: string }> : [];
          if (chain.length === 0) return true;
          const step = Number(task.reviewStep ?? 0);
          const current = chain[step] as { mode?: string; reviewer?: string } | undefined;
          // A Codex step (gate or final) is run by the scheduler, so it is not waitable yet.
          return step >= chain.length || (current?.mode === 'final' && !String(current.reviewer || '').startsWith('codex:'));
        };
        const complete = (): boolean => (mode === 'all' && targetIds
          ? targetIds.every((id) => reached.has(id))
          : reached.size > 0);
        const checkCurrent = async (): Promise<void> => {
          for (const id of targetIds || []) {
            if (reached.has(id)) continue;
            try {
              const data = await callApi<Record<string, unknown>>('GET', `/api/tasks/${toRouteId(id)}`);
              const task = (data.task || data) as Record<string, unknown>;
              if (task && isWaitable(task)) reached.set(id, String(task.status));
            } catch {
              // The task may not exist yet; its event can still arrive.
            }
          }
        };

        await checkCurrent();
        let timedOut = false;
        if (!complete()) {
          const outcome = await new Promise<'done' | 'timeout' | { error: unknown }>((resolve) => {
            let token: string;
            try {
              token = getToken();
            } catch (e) {
              resolve({ error: e });
              return;
            }
            const port = getPort();
            const abortController = new AbortController();
            let settled = false;
            const finish = (value: 'done' | 'timeout' | { error: unknown }) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              abortController.abort();
              resolve(value);
            };
            const timer = setTimeout(() => finish('timeout'), timeoutSec * 1000);
            const targetEventTypes: Record<string, string> = {
              'task.review_ready': 'review',
              'task.blocked': 'blocked',
              'task.failed': 'failed',
              'task.waiting_quota': 'waiting_quota',
              'task.done': 'done',
            };

            fetch(`${getBaseUrl()}/api/events?token=${token}`, {
              headers: { Host: `127.0.0.1:${port}` },
              signal: abortController.signal,
            })
              .then(async (res) => {
                if (!res.ok || !res.body) {
                  finish({ error: new Error(`Lỗi kết nối SSE: ${res.status}`) });
                  return;
                }
                // A task may have changed between the first check and the stream opening.
                await checkCurrent();
                if (complete()) {
                  finish('done');
                  return;
                }
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';
                try {
                  while (!settled) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    const parts = buffer.split('\n\n');
                    buffer = parts.pop() || '';
                    for (const part of parts) {
                      let eventType = '';
                      let dataStr = '';
                      for (const line of part.split('\n')) {
                        if (line.startsWith('event: ')) eventType = line.slice(7).trim();
                        else if (line.startsWith('data: ')) dataStr = line.slice(6).trim();
                      }
                      if (!(eventType in targetEventTypes)) continue;
                      let data: { taskId?: string; payload?: { taskId?: string } } = {};
                      try {
                        data = JSON.parse(dataStr) as { taskId?: string; payload?: { taskId?: string } };
                      } catch {
                        // ignore
                      }
                      const taskId = data.taskId || data.payload?.taskId || '';
                      if (!taskId || (targetIds && !targetIds.includes(taskId))) continue;
                      reached.set(taskId, targetEventTypes[eventType]);
                      if (complete()) {
                        finish('done');
                        return;
                      }
                    }
                  }
                } catch (err: unknown) {
                  if ((err as { name?: string })?.name !== 'AbortError') finish({ error: err });
                }
              })
              .catch((err: unknown) => {
                if ((err as { name?: string })?.name !== 'AbortError') finish({ error: err });
              });
          });
          if (typeof outcome === 'object') return handleError(outcome.error);
          timedOut = outcome === 'timeout';
        }

        const clip = (text: unknown, max = 600): string | undefined => {
          if (typeof text !== 'string' || !text.trim()) return undefined;
          const flat = text.replace(/\n{3,}/g, '\n\n').trim();
          return flat.length > max ? `${flat.slice(0, max)}…` : flat;
        };
        const nextStep: Record<string, string> = {
          review: 'Đọc diff (hub_task) rồi gọi hub_review',
          blocked: 'Đọc summary, bổ sung đề bài (hub_update_task) hoặc trả lời rồi gọi hub_retry',
          failed: 'Xem hub_task_log rồi gọi hub_retry',
          waiting_quota: 'Không cần làm gì: hub tự chạy lại khi có quota',
          done: 'Không cần làm gì',
        };
        const tasks = [];
        for (const id of targetIds || [...reached.keys()]) {
          const entry: Record<string, unknown> = { id };
          try {
            const data = await callApi<Record<string, unknown>>('GET', `/api/tasks/${toRouteId(id)}`);
            const task = (data.task || data) as Record<string, unknown>;
            const status = reached.get(id) || String(task.status);
            entry.title = task.title;
            entry.status = status;
            entry.changed = reached.has(id);
            const summary = clip(status === 'blocked' || status === 'failed'
              ? (data.blockedReason || data.blockedContent || data.doneReport)
              : (data.doneReport || data.doneContent));
            if (summary) entry.summary = summary;
            if (Array.isArray(data.commits)) entry.commits = data.commits.length;
            entry.next = nextStep[status] || 'Đang chạy: gọi lại hub_wait';
          } catch (err: unknown) {
            entry.status = reached.get(id) || 'unknown';
            entry.error = err instanceof Error ? err.message : String(err);
          }
          tasks.push(entry);
        }
        const result = {
          mode,
          complete: complete(),
          timedOut,
          waitedSec: Math.round((Date.now() - startedAt) / 1000),
          tasks,
        };
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    };

  server.tool(
    'hub_wait',
    'Chờ task chuyển sang review, blocked, failed, waiting_quota hoặc done. mode "any" (mặc định) trả về khi một task đổi trạng thái; mode "all" chờ đủ mọi task trong ids. Kết quả là JSON gọn cho từng task: trạng thái, tóm tắt báo cáo DONE/BLOCKED, số commit và việc nên làm tiếp.',
    waitSchema,
    waitForTasks,
  );

  server.tool(
    'hub_run',
    'Giao một việc đơn lẻ và chờ kết quả trong một lần gọi: tạo task, đưa vào hàng đợi, chờ tới khi review/blocked/failed/waiting_quota/done rồi trả JSON như hub_wait. Hết thời gian chờ thì gọi hub_wait với id trả về. Kế hoạch từ 2 task trở lên dùng hub_create_batch.',
    {
      project: z.string().describe('ID của project'),
      slug: z.string().describe('Slug định danh task'),
      title: z.string().describe('Tiêu đề task'),
      body: z.string().describe('Đề bài task dạng markdown'),
      level: z.enum(['easy', 'hard']).optional().describe('Độ khó của task (easy hoặc hard)'),
      modelChain: z.array(z.string()).optional().describe('Chuỗi model chỉ định'),
      timeoutSec: z.number().int().positive().optional().describe('Thời gian chờ tối đa bằng giây (mặc định 1800, tối đa 1800)'),
    },
    async (args) => {
      try {
        assertProject(args.project, 'Tạo task');
        const { timeoutSec, ...task } = args;
        const res = await callApi<{ id: string }>('POST', '/api/tasks', {
          ...task,
          start: true,
          fromClaude: true,
          sessionId: options?.chatSessionId || process.env.AGENTHUB_CHAT_SESSION_ID,
        });
        return await waitForTasks({ ids: [res.id], mode: 'all', timeoutSec: timeoutSec ?? 1800 });
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  // 14. hub_git
  server.tool(
    'hub_git',
    'Chạy lệnh git an toàn (status, log, diff, show) trong thư mục project',
    {
      project: z.string().describe('ID hoặc đường dẫn của project'),
      args: z.array(z.string()).describe('Các tham số git (args[0] phải thuộc status|log|diff|show)'),
    },
    async (toolArgs) => {
      try {
        if (!toolArgs.args || toolArgs.args.length === 0) {
          throw new Error('args không được để trống');
        }

        const subCmd = toolArgs.args[0];
        if (!['status', 'log', 'diff', 'show'].includes(subCmd)) {
          throw new Error(`Lệnh git "${subCmd}" không được phép. Chỉ chấp nhận: status, log, diff, show`);
        }

        for (const arg of toolArgs.args) {
          const trimmed = arg.trim();
          if (
            trimmed.startsWith('--output') ||
            trimmed.startsWith('--ext-diff') ||
            trimmed.startsWith('-c') ||
            trimmed.startsWith('--exec')
          ) {
            throw new Error(`Tham số "${arg}" bị từ chối vì lý do an toàn`);
          }
        }

        let projectPath: string | null = null;
        try {
          const p = await callApi<{ id: string; path: string }>('GET', `/api/projects/${encodeURIComponent(toolArgs.project)}`);
          if (p && p.path) {
            projectPath = p.path;
          }
        } catch {
          // ignore error and search list
        }

        if (!projectPath) {
          try {
            const projects = await callApi<Array<{ id: string; name?: string; path?: string }>>('GET', '/api/projects');
            const found = projects.find(
              (p) => p.id === toolArgs.project || p.name === toolArgs.project || p.path === toolArgs.project,
            );
            if (found && found.path) {
              projectPath = found.path;
            }
          } catch {
            // ignore
          }
        }

        if (!projectPath && fs.existsSync(toolArgs.project)) {
          projectPath = toolArgs.project;
        }

        if (!projectPath) {
          throw new Error(`Không tìm thấy project "${toolArgs.project}"`);
        }

        const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
          execFile(
            'git',
            ['-C', projectPath, ...toolArgs.args],
            { timeout: 30000, maxBuffer: 10 * 1024 * 1024, encoding: 'utf-8' },
            (err, so, se) => {
              if (err) {
                const combined = [se, so, err.message].filter(Boolean).join('\n');
                reject(new Error(combined || String(err)));
              } else {
                resolve({ stdout: so || '', stderr: se || '' });
              }
            },
          );
        });

        let output = stdout || '';
        if (stderr) {
          output = output ? `${output}\n${stderr}` : stderr;
        }

        const MAX_BYTES = 64 * 1024;
        const buf = Buffer.from(output, 'utf-8');
        if (buf.byteLength > MAX_BYTES) {
          output = buf.subarray(0, MAX_BYTES).toString('utf-8') + '\n... [output truncated at 64KB]';
        }

        return {
          content: [{
            type: 'text',
            text: output || '(không có output)',
          }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  server.tool(
    'hub_claude_usage',
    'Xem chi phí Claude đo được theo task hoặc tổng trong hôm nay',
    { taskId: z.string().optional() },
    async ({ taskId }) => {
      try {
        const path = taskId ? `/api/tasks/${encodeURIComponent(taskId)}` : '/api/claude/usage/today';
        const data = await callApi<Record<string, unknown>>('GET', path);
        if (taskId) {
          const cost = data.claudeCost as { effectiveTokens?: number; sessions?: number } | undefined;
          return { content: [{ type: 'text', text: `${taskId}: ${cost?.effectiveTokens || 0} effective tokens trong ${cost?.sessions || 0} phiên` }] };
        }
        return { content: [{ type: 'text', text: `Claude hôm nay: ${Number(data.effectiveTokens || 0).toLocaleString()} effective tokens qua ${Number(data.sessions || 0)} phiên` }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  // hub_savings
  server.tool(
    'hub_savings',
    'Xem báo cáo hiệu quả ủy quyền worker (token đã tiết kiệm, số dòng code, tỷ lệ tiết kiệm)',
    {
      project: z.string().optional().describe('Lọc theo project ID'),
      since: z.string().optional().describe('Lọc từ ngày hoặc timestamp'),
    },
    async ({ project, since }) => {
      try {
        const queryParams = new URLSearchParams();
        if (project) queryParams.set('project', project);
        if (since) queryParams.set('since', since);
        const qStr = queryParams.toString() ? `?${queryParams.toString()}` : '';

        const data = await callApi<{
          summary: {
            totalWorkerTokens: number;
            claudeSavedTokens: number;
            claudeCostTokens: number;
            savingsRatio: number;
            totalLinesAdded: number;
            totalLinesDeleted: number;
            totalLinesChanged: number;
            tasksApprovedCount: number;
            avgReviewRounds: number;
          };
          tasks: Array<{
            taskId: string;
            model: string;
            linesAdded: number;
            linesDeleted: number;
            tokens: number;
            estimated: boolean;
            reviewRounds: number;
          }>;
        }>('GET', `/api/savings${qStr}`);

        const s = data.summary;
        const pct = (s.savingsRatio * 100).toFixed(1);
        const lines: string[] = [
          `Hiệu quả ủy quyền: Claude tiết kiệm ~${s.claudeSavedTokens.toLocaleString()} tokens (${pct}%), chi phí ~${s.claudeCostTokens.toLocaleString()} tokens`,
          `Code worker: +${s.totalLinesAdded.toLocaleString()} / -${s.totalLinesDeleted.toLocaleString()} dòng (${s.totalLinesChanged.toLocaleString()} dòng thay đổi)`,
          `Task đã duyệt: ${s.tasksApprovedCount} · Trung bình vòng review: ${s.avgReviewRounds.toFixed(1)}`,
        ];

        if (data.tasks && data.tasks.length > 0) {
          lines.push('\nChi tiết theo task:');
          for (const t of data.tasks.slice(0, 15)) {
            const est = t.estimated ? '≈' : '';
            lines.push(
              `- ${t.taskId}: ${t.model} · +${t.linesAdded}/-${t.linesDeleted} dòng · ${est}${t.tokens.toLocaleString()} tokens · ${t.reviewRounds} vòng review`,
            );
          }
          if (data.tasks.length > 15) {
            lines.push(`... và ${data.tasks.length - 15} task khác`);
          }
        }

        return {
          content: [{ type: 'text', text: lines.join('\n') }],
        };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  server.tool(
    'hub_brain_directive',
    'Thêm, liệt kê hoặc xoá chỉ thị bắt buộc cho bộ não',
    {
      action: z.enum(['add', 'list', 'remove']),
      id: z.string().optional(),
      projectId: z.string().nullable().optional(),
      text: z.string().optional(),
    },
    async (args) => {
      try {
        const targetProject = args.projectId ?? scopedProject();
        assertProject(targetProject, 'Chỉ thị');
        if (args.action === 'list') {
          const query = targetProject ? `?projectId=${encodeURIComponent(targetProject)}` : '';
          const rows = await callApi<Array<{ id: string; projectId: string | null; text: string }>>('GET', `/api/brain/directives${query}`);
          return { content: [{ type: 'text', text: rows.length ? rows.map((row) => `- ${row.id}: ${row.text}`).join('\n') : '(không có chỉ thị)' }] };
        }
        if (args.action === 'remove') {
          if (!args.id) throw new Error('id là bắt buộc khi xoá chỉ thị');
          // The API also verifies ownership of the directive's project.
          const query = targetProject ? `?projectId=${encodeURIComponent(targetProject)}` : '';
          await callApi('DELETE', `/api/brain/directives/${encodeURIComponent(args.id)}${query}`);
          return { content: [{ type: 'text', text: `✓ Đã xoá chỉ thị ${args.id}` }] };
        }
        if (!args.text?.trim()) throw new Error('text là bắt buộc khi thêm chỉ thị');
        const row = await callApi<{ id: string }>('POST', '/api/brain/directives', { projectId: targetProject || null, text: args.text, createdBy: 'assistant' });
        return { content: [{ type: 'text', text: `✓ Đã thêm chỉ thị ${row.id}` }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_ask_brain',
    'Gửi một câu hỏi cần quyết định cho bộ não',
    { question: z.string().min(1), projectId: z.string().nullable().optional() },
    async (args) => {
      try {
        const projectId = args.projectId ?? scopedProject();
        assertProject(projectId, 'Hỏi bộ não');
        const result = await callApi<{ queued?: boolean }>('POST', '/api/brain/ask', {
          ...args,
          projectId,
          sourceSessionId: options?.chatSessionId || process.env.AGENTHUB_CHAT_SESSION_ID,
        });
        return { content: [{ type: 'text', text: result.queued ? '✓ Đã xếp câu hỏi cho bộ não; câu trả lời sẽ được gửi lại.' : '✓ Đã gửi câu hỏi cho bộ não.' }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_task_message',
    'Gửi chỉ dẫn hoặc câu trả lời cho worker ĐANG CHẠY mà không dừng lượt chạy: ghi vào .agenthub/inbox.md, worker đọc sau mỗi bước lớn và `agenthub ask` nhận ngay. Task chưa chạy thì dùng hub_update_task appendBody.',
    {
      id: z.string().describe('Task ID'),
      message: z.string().min(1).describe('Nội dung chỉ dẫn hoặc câu trả lời'),
    },
    async (args) => {
      try {
        const taskId = toTaskId(args.id);
        assertTaskId(taskId, 'Gửi chỉ dẫn');
        const from = process.env.AGENTHUB_CHAT_KIND === 'brain' ? 'brain' : 'claude';
        await callApi('POST', `/api/tasks/${toRouteId(taskId)}/message`, { message: args.message, from });
        return { content: [{ type: 'text', text: `✓ Đã gửi chỉ dẫn cho task "${taskId}"` }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_pause',
    'Tạm dừng một task',
    {
      id: z.string().describe('ID của task cần tạm dừng'),
      reason: z.enum(['manual', 'load', 'brain_load']).optional().describe('Lý do tạm dừng: load (khi máy quá tải để tự tiếp tục khi hạ tải) hoặc manual (tạm dừng thủ công)'),
    },
    async ({ id, reason }) => {
      try {
        assertTaskId(id, 'Tạm dừng task');
        await callApi('POST', `/api/tasks/${toRouteId(id)}/pause`, { reason });
        return { content: [{ type: 'text', text: `✓ Đã tạm dừng ${id}` }] };
      }
      catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_resume',
    'Tiếp tục một task đã tạm dừng',
    { id: z.string() },
    async ({ id }) => {
      try { assertTaskId(id, 'Tiếp tục task'); await callApi('POST', `/api/tasks/${toRouteId(id)}/resume`); return { content: [{ type: 'text', text: `✓ Đã tiếp tục ${id}` }] }; }
      catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_gitea_sync',
    'Đồng bộ mã nguồn với Gitea theo cấu hình project (tạo PR, merge)',
    { projectId: z.string().optional() },
    async (args) => {
      try {
        const targetProject = args.projectId ?? scopedProject();
        if (!targetProject) throw new Error('projectId là bắt buộc');
        assertProject(targetProject, 'Đồng bộ Gitea');
        const result = await callApi<Record<string, unknown>>('POST', `/api/projects/${encodeURIComponent(targetProject)}/gitea/sync`);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err: unknown) { return handleError(err); }
    },
  );

  server.tool(
    'hub_remote_deploy',
    'Kích hoạt remote deploy cho một project',
    { projectId: z.string().describe('ID của project') },
    async ({ projectId }) => {
      try {
        const targetProject = projectId || scopedProject();
        if (!targetProject) throw new Error('Cần cung cấp projectId');
        const result = await callApi('POST', `/api/projects/${encodeURIComponent(targetProject)}/remote-deploy`);
        return { content: [{ type: 'text', text: `✓ Đã kích hoạt remote deploy cho project "${targetProject}": ${JSON.stringify(result)}` }] };
      } catch (err: unknown) {
        return handleError(err);
      }
    },
  );

  server.tool('hub_effective_config', 'Đọc cấu hình hiệu lực của project', { project: z.string() }, async ({ project }) => {
    try { assertProject(project, 'Đọc cấu hình'); return { content: [{ type: 'text', text: JSON.stringify(await callApi('GET', `/api/setup/effective-config/${encodeURIComponent(project)}`)) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_presets', 'Liệt kê các preset cấu hình', {}, async () => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await callApi('GET', '/api/setup/presets')) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_departments', 'Liệt kê phòng ban', {}, async () => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await callApi('GET', '/api/setup/departments')) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_preset_apply', 'Xem hoặc áp dụng preset cấu hình', { scope: z.string(), preset: z.string(), dryRun: z.boolean().default(true) }, async (args) => {
    try { assertSetupWriteAllowed('hub_preset_apply', args.dryRun); return { content: [{ type: 'text', text: JSON.stringify(await callApi('POST', '/api/setup/preset-apply', args)) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_project_settings', 'Xem hoặc cập nhật settings project', { project: z.string(), patch: z.record(z.unknown()), dryRun: z.boolean().default(true) }, async (args) => {
    try { assertProject(args.project, 'Cấu hình project'); assertSetupWriteAllowed('hub_project_settings', args.dryRun); return { content: [{ type: 'text', text: JSON.stringify(await callApi('POST', `/api/setup/project-settings/${encodeURIComponent(args.project)}`, args)) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_department', 'Xem hoặc cập nhật phòng ban và gán project', { id: z.string().optional(), patch: z.record(z.unknown()), assignProjects: z.array(z.string()).optional(), dryRun: z.boolean().default(true) }, async (args) => {
    try { assertSetupWriteAllowed('hub_department', args.dryRun); return { content: [{ type: 'text', text: JSON.stringify(await callApi('POST', '/api/setup/department', args)) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_config_set', 'Xem hoặc cập nhật một key config an toàn', { path: z.string(), value: z.unknown(), dryRun: z.boolean().default(true) }, async (args) => {
    try { assertSetupWriteAllowed('hub_config_set', args.dryRun); return { content: [{ type: 'text', text: JSON.stringify(await callApi('POST', '/api/setup/config-set', args)) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_integration_discover', 'Dò thông tin tích hợp chỉ đọc', { kind: z.enum(['openproject', 'gitea', 'checks']), sourceId: z.string().optional(), url: z.string().optional(), project: z.string().optional() }, async (args) => {
    try { if (args.project) assertProject(args.project, 'Dò tích hợp'); return { content: [{ type: 'text', text: JSON.stringify(await callApi('POST', '/api/setup/integration-discover', args)) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_request_secret', 'Yêu cầu người dùng nhập bí mật qua giao diện an toàn', { kind: z.enum(['openproject-key', 'gitea-token', 'deploy-env', 'telegram-token']), target: z.string(), label: z.string() }, async (args) => {
    try { const result = await callApi<{ configured: boolean; reason?: string; url?: string }>('POST', '/api/secrets/requests', args, 10 * 60 * 1000 + 30_000); return { content: [{ type: 'text', text: JSON.stringify(result) }] }; }
    catch (err: unknown) { return handleError(err); }
  });
  server.tool('hub_setup_import', 'Đối chiếu hoặc nhập file agenthub-setup.json; mặc định chỉ dry-run', { file: z.string(), dryRun: z.boolean().default(true) }, async (args) => {
    try {
      assertSetupWriteAllowed('hub_setup_import', args.dryRun);
      const result = await callApi('POST', '/api/setup/import', args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (err: unknown) { return handleError(err); }
  });

  // Read-only tools say so, so a client can run them without asking the user each time.
  for (const name of MCP_READ_ONLY_TOOLS) {
    registeredTools.get(name)?.update({ annotations: { readOnlyHint: true, openWorldHint: false } });
  }
  registeredTools.get('hub_cancel')?.update({ annotations: { destructiveHint: true, openWorldHint: false } });

  return server;
}

/**
 * Reads what the hub has turned on and hides the tool groups this session cannot use. Any failure
 * (daemon down, slow answer) keeps every tool, so a session is never left without a tool it needs.
 */
export async function applyAutoToolsets(server: McpServer, options?: McpServerOptions, timeoutMs = 1500): Promise<string[]> {
  const tools = registeredToolsByServer.get(server);
  if (!tools) return [];
  try {
    const token = options?.token || readExistingToken(options?.tokenPath || getTokenPath());
    if (!token) return [];
    const port = options?.port || parseInt(process.env.AGENTHUB_PORT || '7700', 10);
    const baseUrl = options?.baseUrl || `http://127.0.0.1:${port}`;
    const get = async <T>(apiPath: string): Promise<T> => {
      const res = await fetch(`${baseUrl}${apiPath}`, {
        headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json() as T;
    };
    const [sources, projects] = await Promise.all([
      get<unknown[]>('/api/integrations/openproject/sources'),
      get<Array<{ settings?: { gitea?: { enabled?: boolean }; remoteDeploy?: { enabled?: boolean } } }>>('/api/projects'),
    ]);
    const hidden = hiddenMcpTools({
      hubChat: Boolean(options?.chatSessionId || process.env.AGENTHUB_CHAT_SESSION_ID),
      openProjectSources: Array.isArray(sources) ? sources.length : 0,
      giteaProjects: projects.filter((project) => project.settings?.gitea?.enabled).length,
      remoteDeployProjects: projects.filter((project) => project.settings?.remoteDeploy?.enabled).length,
    });
    for (const name of hidden) tools.get(name)?.disable();
    return hidden.filter((name) => tools.has(name));
  } catch {
    return [];
  }
}

export async function runMcpServer(options?: McpServerOptions): Promise<void> {
  const server = createMcpServer(options);
  await applyAutoToolsets(server, options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
