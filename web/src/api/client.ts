import {
  BrainStatus,
  ClaudeQuota,
  CheckProfileResponse,
  CreateProfileInput,
  CreateProjectInput,
  CreateNewProjectInput,
  DeployStatus,
  CreateTaskInput,
  CaptureTaskInput,
  HubStatus,
  LoginSessionResponse,
  Profile,
  Project,
  Run,
  ProjectInspection,
  RetryTaskInput,
  ReviewTaskInput,
  SystemConfig,
  Task,
  TaskDetail,
  TaskNote,
  TaskTimelineItem,
  UpdateProjectInput,
  UpdateTaskInput,
  VersionResponse,
  SavingsReport,
  DailyUsageReport,
  OrphanProcess,
  KnowledgeEntry,
  TaskGraphResponse,
  ModelOptions,
  TaskBatch,
  CreateBatchInput,
  PerfReport,
  Department,
  EventItem,
  PresetDetails,
  GlobalPresetStatus,
  ApplyPresetInput,
  ApplyPresetResult,
  EffectiveConfigResponse,
  OpenProjectSource, OpenProjectSourceInput, OpenProjectStatusDto, OpenProjectTypeDto, OpenProjectSyncResult, GiteaStatus, RemoteDeployStatus, ProjectGitStatus,
  CockpitScanResult, CockpitImportResult, CockpitSource,
} from '../types/api';
import { getActiveLocale, translateApiErrorMessage } from '../utils/apiError';

export interface ClaudeSession {
  sessionId: string;
  cwd: string;
  title: string | null;
  model: string | null;
  messages: number;
  effectiveTokens: number;
  lastAt: string | null;
  active: boolean;
  topTasks: Array<{ taskId: string; effectiveTokens: number }>;
  limitResetAt?: number | null;
  autoResumeEnabled?: number;
}

export const getPerf = () => apiFetch<PerfReport>('/api/perf');

export async function getModelOptions(): Promise<ModelOptions> {
  return apiFetch<ModelOptions>('/api/models');
}

export async function refreshModels(): Promise<ModelOptions> {
  return apiFetch<ModelOptions>('/api/models/refresh', { method: 'POST' });
}

export interface SetupStatus {
  node: { version: string; ok: boolean };
  git: { version: string | null; installed: boolean };
  tools: Array<{ id: 'claude' | 'codex' | 'agy'; installed: boolean; version: string | null; path: string | null; manual: boolean; docsUrl?: string; installing: boolean }>;
  profiles: Profile[];
  mcpRegistered: boolean;
  serviceRunning: boolean;
  setupCompletedAt?: string;
  setupSkippedAt?: string;
}

export const getSetupStatus = () => apiFetch<SetupStatus>('/api/setup/status');
export const installSetupTool = (tool: string) => apiFetch<{ jobId: string }>(`/api/setup/install/${encodeURIComponent(tool)}`, { method: 'POST' });
export const completeSetup = (skip = false) => apiFetch(`/api/setup/${skip ? 'skip' : 'complete'}`, { method: 'POST' });
export const installSetupMcp = () => apiFetch('/api/setup/mcp', { method: 'POST' });
export const getSetupLog = (tool: string) => apiFetch<string>(`/api/setup/log/${encodeURIComponent(tool)}`);

const TOKEN_STORAGE_KEY = 'agenthub_token';
export const API_REQUEST_TIMEOUT_MS = 15_000;
/** Claude usage is read by driving the CLI's /usage screen, which the server allows up to 45s. */
export const USAGE_REFRESH_TIMEOUT_MS = 60_000;

let unauthorizedListeners: Array<() => void> = [];

export class AuthError extends Error {
  constructor(message = getActiveLocale() === 'en' ? 'Unauthenticated or invalid token' : 'Chưa xác thực hoặc token không hợp lệ') {
    super(message);
    this.name = 'AuthError';
  }
}

export function subscribeUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.push(listener);
  return () => {
    unauthorizedListeners = unauthorizedListeners.filter((l) => l !== listener);
  };
}

function notifyUnauthorized() {
  for (const listener of unauthorizedListeners) {
    try {
      listener();
    } catch {
      // ignore listener error
    }
  }
}

export function getToken(): string | null {
  return sessionStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setToken(token: string): void {
  sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function clearToken(): void {
  sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  notifyUnauthorized();
}

/**
 * Reads token from window.location.hash (#token=...)
 * Stores it into sessionStorage and cleans the hash from the URL.
 */
export function initTokenFromHash(): string | null {
  if (typeof window === 'undefined') return null;

  const hash = window.location.hash;
  if (hash) {
    const match = hash.match(/(?:^#|&|\?)token=([^&]+)/);
    if (match && match[1]) {
      const token = decodeURIComponent(match[1]);
      setToken(token);
      // Remove hash from URL without reloading
      const cleanUrl = window.location.pathname + window.location.search;
      window.history.replaceState(null, '', cleanUrl);
      return token;
    }
  }
  return getToken();
}

export interface ApiFetchOptions extends RequestInit {
  responseType?: 'json' | 'text' | 'blob';
  timeoutMs?: number;
}

export async function apiFetch<T>(path: string, { timeoutMs = API_REQUEST_TIMEOUT_MS, ...options }: ApiFetchOptions = {}): Promise<T> {
  const token = getToken();
  if (!token) {
    notifyUnauthorized();
    throw new AuthError(getActiveLocale() === 'en' ? 'Missing authentication token' : 'Thiếu token xác thực');
  }

  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (!headers.has('Accept-Language')) {
    headers.set('Accept-Language', getActiveLocale());
  }

  if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (options.signal?.aborted) {
    controller.abort();
  } else {
    options.signal?.addEventListener('abort', onAbort, { once: true });
  }
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(path, {
      ...options,
      headers,
      signal: controller.signal,
    });

    if (response.status === 401) {
      clearToken();
      throw new AuthError(getActiveLocale() === 'en' ? 'Token is invalid or expired' : 'Token không hợp lệ hoặc đã hết hạn');
    }

    if (!response.ok) {
      let errorMsg = getActiveLocale() === 'en' ? `Error ${response.status}: ${response.statusText}` : `Lỗi ${response.status}: ${response.statusText}`;
      let errorCode: string | undefined;
      try {
        const errJson = await response.json();
        if (errJson) {
          if (typeof errJson.error === 'string') {
            errorCode = errJson.error;
          } else if (typeof errJson.code === 'string') {
            errorCode = errJson.code;
          }

          if (errJson.message) {
            errorMsg = errJson.message;
          } else if (errJson.error) {
            errorMsg = errJson.error;
          }
        }
      } catch {
        try {
          const errText = await response.text();
          if (errText) errorMsg = errText;
        } catch {
          // fallback
        }
      }
      const rawMsg = errorMsg;
      errorMsg = translateApiErrorMessage(errorMsg, errorCode, getActiveLocale());
      const err: any = new Error(errorMsg);
      err.status = response.status;
      err.code = errorCode;
      err.rawMessage = rawMsg;
      throw err;
    }

    // Handle empty or text responses
    if (options.responseType === 'blob') {
      return (await response.blob()) as unknown as T;
    }
    if (options.responseType === 'text') {
      return (await response.text()) as unknown as T;
    }
    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      return (await response.json()) as T;
    }
    if (contentType && contentType.startsWith('image/')) {
      return (await response.blob()) as unknown as T;
    }
    return (await response.text()) as unknown as T;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

export async function apiFetchBlob(path: string, options: ApiFetchOptions = {}): Promise<Blob> {
  return apiFetch<Blob>(path, { ...options, responseType: 'blob' });
}

// API methods
export async function getVersion(): Promise<VersionResponse | null> {
  try {
    return await apiFetch<VersionResponse>('/api/version');
  } catch (err: any) {
    if (err?.status === 404 || err?.message?.includes('404')) {
      return null;
    }
    throw err;
  }
}
export async function getStatus(): Promise<HubStatus> {
  return apiFetch<HubStatus>('/api/status');
}

export type FocusState = { projectId: string | null; since: string | null; pauseRunning: boolean };
export const getFocus = () => apiFetch<FocusState>('/api/focus');
export const setFocus = (projectId: string | null, pauseRunning?: boolean) => apiFetch<{ focus: FocusState }>('/api/focus', {
  method: 'PUT',
  body: JSON.stringify({ projectId, ...(pauseRunning === undefined ? {} : { pauseRunning }) }),
});

export async function getOrphans(): Promise<OrphanProcess[]> {
  return apiFetch<OrphanProcess[]>('/api/system/orphans');
}

export async function reapOrphans(): Promise<{ ok: boolean; reaped: number[] }> {
  return apiFetch<{ ok: boolean; reaped: number[] }>('/api/system/orphans/reap', {
    method: 'POST',
  });
}

export async function getBrain(): Promise<BrainStatus> {
  return apiFetch<BrainStatus>('/api/brain');
}

export async function getClaudeQuota(): Promise<ClaudeQuota> {
  return apiFetch<ClaudeQuota>('/api/claude/quota');
}

export type ClaudeFailover = {
  active: boolean;
  until: number | null;
  resetAt: number | null;
  reason: string | null;
  activatedAt: number | null;
  step: {
    type: string;
    model?: string;
    profile?: string;
    engine?: string;
    dailyCapUSD?: number;
  } | null;
  stepIndex: number;
  dailyCostUSD: number;
  apiKeyConfigured: boolean;
  evidence?: { file: string; line: number; observedAt: string } | null;
  lastActivityAt?: string | null;
};

export async function getClaudeFailover(): Promise<ClaudeFailover> {
  return apiFetch<ClaudeFailover>('/api/claude/failover');
}

export async function clearClaudeFailover(): Promise<ClaudeFailover> {
  return apiFetch<ClaudeFailover>('/api/claude/failover/clear', { method: 'POST' });
}

export async function getClaudeApiKeyStatus(): Promise<{ configured: boolean }> {
  return apiFetch<{ configured: boolean }>('/api/claude/api-key');
}

export async function setClaudeApiKey(apiKey: string): Promise<{ configured: boolean }> {
  return apiFetch<{ configured: boolean }>('/api/claude/api-key', {
    method: 'PUT',
    body: JSON.stringify({ apiKey }),
  });
}

export async function rescanClaudeSessions(): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>('/api/claude/sessions/rescan', { method: 'POST' });
}

export async function dismissClaudeSessionLimit(sessionId: string): Promise<{ ok: boolean; sessionId: string }> {
  return apiFetch<{ ok: boolean; sessionId: string }>(`/api/claude/sessions/${encodeURIComponent(sessionId)}/dismiss-limit`, { method: 'POST' });
}

export async function cleanResetClaudeSessions(): Promise<{ ok: boolean; cleared: number }> {
  return apiFetch<{ ok: boolean; cleared: number }>('/api/claude/sessions/clean-reset', { method: 'POST' });
}

export async function getProjects(): Promise<Project[]> {
  return apiFetch<Project[]>('/api/projects');
}

export const getProject = (id: string) => apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}`);

export type AssetStyleSuggestion = { style: string; summary: string; engine: string; model: string; profile: string };
export const suggestAssetStyle = (projectId: string, current?: string) =>
  apiFetch<AssetStyleSuggestion>(`/api/projects/${encodeURIComponent(projectId)}/assets/style-suggestion`, {
    method: 'POST', body: JSON.stringify(current ? { current } : {}), timeoutMs: 260_000,
  });

export const getProjectGitStatus = (projectId: string) =>
  apiFetch<ProjectGitStatus>(`/api/projects/${encodeURIComponent(projectId)}/git`);

export const getOpenProjectSources = () => apiFetch<OpenProjectSource[]>('/api/integrations/openproject/sources');
export const saveOpenProjectSource = (id: string, data: OpenProjectSourceInput) => apiFetch<OpenProjectSource>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) });
export const deleteOpenProjectSource = (id: string) => apiFetch<{ ok: boolean }>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const saveOpenProjectKey = (id: string, key: string) => apiFetch<{ configured: boolean }>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/key`, { method: 'PUT', body: JSON.stringify({ key }) });
export const testOpenProjectConnection = (id: string) => apiFetch<{ ok: boolean; name?: string }>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/test`, { method: 'POST' });
export const syncOpenProject = (id: string) => apiFetch<OpenProjectSyncResult>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/sync`, { method: 'POST' });
export const getOpenProjectStatuses = (id: string) => apiFetch<OpenProjectStatusDto[]>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/statuses`);
export const getOpenProjectTypes = (id: string) => apiFetch<OpenProjectTypeDto[]>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/types`);
export const createOpenProjectDailyReport = (id: string) => apiFetch<{ ok: boolean; path: string; content: string }>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/daily-report`, { method: 'POST' });
export const getOpenProjectTimeEntryActivities = (id: string) => apiFetch<Array<{ id: number; name: string }>>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/time-entry-activities`);
export const cloneOpenProjectSource = (id: string, data: { project: string; id?: string }) => apiFetch<OpenProjectSource>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/clone`, { method: 'POST', body: JSON.stringify(data) });
export interface TimesheetEntryDto { wpId: number; displayId: string; subject: string; hours: number; rawHours: number; estimateHours: number; comment: string; kind: 'commit' | 'manual' | 'mixed'; pinned: boolean; fixedHours?: number; manualIds?: string[]; writtenAt?: string; writeError?: string; }
export interface TimesheetPreviewDto { sourceId: string; date: string; hours: number; entries: TimesheetEntryDto[]; overMinimum: boolean; fixedHours?: number; fixedOverHours?: boolean; missingFromDate?: number[]; }
export const getTimesheet = (sourceId: string, date: string) => apiFetch<TimesheetPreviewDto>(`/api/timesheet?sourceId=${encodeURIComponent(sourceId)}&date=${encodeURIComponent(date)}`);
export const searchOpenProjectWorkPackages = (sourceId: string, q: string) => apiFetch<Array<{ id: number; displayId: string; subject: string }>>(`/api/integrations/openproject/sources/${encodeURIComponent(sourceId)}/work-packages?q=${encodeURIComponent(q)}`);
export const addTimesheetManual = (input: Record<string, unknown>) => apiFetch('/api/timesheet/manual', { method: 'POST', body: JSON.stringify(input) });
export const updateTimesheetManual = (id: string, input: Record<string, unknown>) => apiFetch(`/api/timesheet/manual/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) });
export const deleteTimesheetManual = (id: string) => apiFetch(`/api/timesheet/manual/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const writeTimesheetDay = (input: { sourceId: string; date: string; hours: number }) => apiFetch('/api/timesheet/day', { method: 'PATCH', body: JSON.stringify(input) });
export const previewOpenProjectTimesheet = (id: string) => apiFetch<unknown>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/timesheet`);
export const runOpenProjectTimesheet = (id: string) => apiFetch<unknown>(`/api/integrations/openproject/sources/${encodeURIComponent(id)}/timesheet/run`, { method: 'POST', body: JSON.stringify({}) });
export const saveGiteaToken = (projectId: string, token: string) => apiFetch<{ configured: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/gitea/token`, { method: 'PUT', body: JSON.stringify({ token }) });
export const getGiteaStatus = (projectId: string) => apiFetch<GiteaStatus>(`/api/projects/${encodeURIComponent(projectId)}/gitea/status`);
export const syncGitea = (projectId: string) => apiFetch<GiteaStatus>(`/api/projects/${encodeURIComponent(projectId)}/gitea/sync`, { method: 'POST' });
export const saveRemoteDeployEnv = (projectId: string, env: Record<string, string>) => apiFetch<{ keys: string[] }>(`/api/projects/${encodeURIComponent(projectId)}/remote-deploy/env`, { method: 'PUT', body: JSON.stringify(env) });
export const triggerRemoteDeploy = (projectId: string) => apiFetch<RemoteDeployStatus>(`/api/projects/${encodeURIComponent(projectId)}/remote-deploy`, { method: 'POST' });
export const getRemoteDeployStatus = (projectId: string) => apiFetch<RemoteDeployStatus>(`/api/projects/${encodeURIComponent(projectId)}/remote-deploy/status`);

export const getDepartments = () => apiFetch<Department[]>('/api/departments');
export const createDepartment = (data: Partial<Department> & { name: string }) => apiFetch<Department>('/api/departments', { method: 'POST', body: JSON.stringify(data) });
export const updateDepartment = (id: string, data: Partial<Department>) => apiFetch<Department>(`/api/departments/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
export const deleteDepartment = (id: string) => apiFetch<{ ok: boolean }>(`/api/departments/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const updateDepartmentProfiles = (id: string, profiles: Array<Pick<Department['profiles'][number], 'profileName' | 'share'>>) => apiFetch<Department>(`/api/departments/${encodeURIComponent(id)}/profiles`, { method: 'PUT', body: JSON.stringify({ profiles }) });
export const updateDepartmentProjects = (id: string, data: { projectIds?: string[]; projectId?: string }) => apiFetch<Department>(`/api/departments/${encodeURIComponent(id)}/projects`, { method: 'PUT', body: JSON.stringify(data) });

export const getPresets = () => apiFetch<PresetDetails[]>('/api/presets');
export const getCurrentPreset = () => apiFetch<GlobalPresetStatus>('/api/presets/current');
export const applyPreset = (input: ApplyPresetInput) => apiFetch<ApplyPresetResult>('/api/presets/apply', { method: 'POST', body: JSON.stringify(input) });
export const getEffectiveConfig = (projectId: string) => apiFetch<EffectiveConfigResponse>(`/api/projects/${encodeURIComponent(projectId)}/effective-config`);

export async function getArchivedProjects(): Promise<Project[]> {
  return apiFetch<Project[]>('/api/projects?archived=true');
}

export const inspectProject = (path: string) => apiFetch<ProjectInspection>('/api/projects/inspect', { method: 'POST', body: JSON.stringify({ path }) });
export const inspectProjectGit = (path: string) => apiFetch<ProjectGitStatus>('/api/projects/inspect-git', { method: 'POST', body: JSON.stringify({ path }) });
export const createNewProject = (data: CreateNewProjectInput) => apiFetch<Project>('/api/projects/new', { method: 'POST', body: JSON.stringify(data) });
export const writeProjectGuidance = (projectId: string, content: string) =>
  apiFetch<{ ok: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/guidance`, {
    method: 'POST',
    body: JSON.stringify({ content, confirm: true }),
  });
export const summarizeProjectContext = (projectId: string, data: { sessions: string[]; selections?: Array<{ session: string; text: string }>; notes?: string }) =>
  apiFetch<{ taskId: string; status: string; summary: string | null }>(
    `/api/projects/${encodeURIComponent(projectId)}/summarize-context`,
    { method: 'POST', body: JSON.stringify(data) },
  );
export const getProjectContextSummary = (projectId: string, taskId: string) =>
  apiFetch<{ taskId: string; status: string; summary: string | null }>(
    `/api/projects/${encodeURIComponent(projectId)}/summarize-context/${encodeURIComponent(taskId.replace('/', '~'))}`,
  );

export const rerunProjectDeploy = (id: string) => apiFetch(`/api/projects/${encodeURIComponent(id)}/deploy`, { method: 'POST' });
export const getProjectDeployStatus = (id: string) =>
  apiFetch<DeployStatus | null>(`/api/projects/${encodeURIComponent(id)}/deploy`);

export interface GitInspectResult {
  valid: boolean;
  error?: string;
  message?: string;
  suggestedName?: string;
  defaultBranch?: string;
  currentBranch?: string;
  branches: string[];
  remoteUrl?: string | null;
}

export async function inspectGitRepo(path: string): Promise<GitInspectResult> {
  return apiFetch<GitInspectResult>('/api/git/inspect', {
    method: 'POST',
    body: JSON.stringify({ path }),
  });
}

export async function createProject(data: CreateProjectInput): Promise<Project> {
  return apiFetch<Project>('/api/projects', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateProject(id: string, data: UpdateProjectInput): Promise<Project> {
  return apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function deleteProject(id: string, options?: { purge?: boolean; confirm?: string }): Promise<{ ok: boolean; archived?: boolean; counts?: Record<string, number>; warnings?: string[] }> {
  const query = options?.purge ? `?purge=true&confirm=${encodeURIComponent(options.confirm || '')}` : '';
  return apiFetch<{ ok: boolean; archived?: boolean; counts?: Record<string, number>; warnings?: string[] }>(`/api/projects/${encodeURIComponent(id)}${query}`, {
    method: 'DELETE',
  });
}

export async function restoreProject(id: string): Promise<Project> {
  return apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}/restore`, { method: 'POST' });
}

export async function getProjectKnowledge(projectId: string): Promise<KnowledgeEntry[]> {
  return apiFetch<KnowledgeEntry[]>(`/api/projects/${encodeURIComponent(projectId)}/knowledge`);
}

export async function getProjectKnowledgePage(projectId: string, params: { limit: number; offset?: number; cursor?: string }): Promise<PageResponse<KnowledgeEntry>> {
  const query = new URLSearchParams({ limit: String(params.limit) });
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  if (params.cursor) query.set('cursor', params.cursor);
  return apiFetch<PageResponse<KnowledgeEntry>>(`/api/projects/${encodeURIComponent(projectId)}/knowledge?${query.toString()}`);
}

export interface CiRun {
  projectId: string;
  runId: number;
  workflow: string;
  sha: string;
  status: string;
  conclusion: string | null;
  jobs: string;
  completedAt: string | null;
  url?: string | null;
}

export async function getCiRunsPage(projectId: string, params: { limit: number; offset?: number; cursor?: string }): Promise<PageResponse<CiRun>> {
  const query = new URLSearchParams({ limit: String(params.limit) });
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  if (params.cursor) query.set('cursor', params.cursor);
  return apiFetch<PageResponse<CiRun>>(`/api/projects/${encodeURIComponent(projectId)}/ci/runs?${query.toString()}`);
}

export const getReviewChecklistPreview = (projectId: string) =>
  apiFetch<Array<{ path: string; resolvedPath: string; size: number | null; truncated: boolean; content: string | null; warning?: string }>>(`/api/projects/${encodeURIComponent(projectId)}/review-checklist/preview`);

export async function addProjectKnowledge(
  projectId: string,
  data: { content: string; pinned?: boolean },
): Promise<KnowledgeEntry> {
  return apiFetch<KnowledgeEntry>(`/api/projects/${encodeURIComponent(projectId)}/knowledge`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateProjectKnowledge(
  projectId: string,
  id: number,
  data: { content?: string; pinned?: boolean },
): Promise<KnowledgeEntry> {
  return apiFetch<KnowledgeEntry>(
    `/api/projects/${encodeURIComponent(projectId)}/knowledge/${id}`,
    { method: 'PATCH', body: JSON.stringify(data) },
  );
}

export async function deleteProjectKnowledge(
  projectId: string,
  id: number,
): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/projects/${encodeURIComponent(projectId)}/knowledge/${id}`,
    { method: 'DELETE' },
  );
}

export async function getProfiles(): Promise<Profile[]> {
  return apiFetch<Profile[]>('/api/profiles');
}

export async function getProfileAvatarBlob(name: string, signal?: AbortSignal): Promise<Blob> {
  return apiFetchBlob(`/api/profiles/${encodeURIComponent(name)}/avatar`, { signal });
}

export async function refreshProfileUsage(name: string): Promise<Profile> {
  return apiFetch<Profile>(`/api/profiles/${encodeURIComponent(name)}/usage/refresh`, {
    method: 'POST',
    timeoutMs: USAGE_REFRESH_TIMEOUT_MS,
  });
}

export interface ImportTokensResult {
  success: boolean;
  total: number;
  successCount: number;
  failedCount: number;
  results: Array<{
    name: string;
    email: string;
    action: 'created' | 'updated' | 'skipped';
    status: 'ok' | 'error';
    message?: string;
  }>;
}

/** Nhập tài khoản từ token: Antigravity (mặc định) hoặc Codex (`engine: 'codex'`). */
export async function importAgyTokens(data: {
  engine?: 'agy' | 'codex';
  tokens: any;
  accountType?: 'personal' | 'team' | 'api';
}): Promise<ImportTokensResult> {
  return apiFetch<ImportTokensResult>('/api/profiles/import-tokens', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function scanCockpit(dataDir?: string): Promise<CockpitScanResult> {
  const query = dataDir ? `?dataDir=${encodeURIComponent(dataDir)}` : '';
  return apiFetch<CockpitScanResult>(`/api/integrations/cockpit/scan${query}`);
}

/** Nhập file Export của Cockpit (có thể lẫn Antigravity, Codex, Claude). */
export async function importCockpitExport(content: string, options?: { verify?: boolean }): Promise<ImportTokensResult> {
  return apiFetch<ImportTokensResult>('/api/integrations/cockpit/import-export', {
    method: 'POST',
    body: JSON.stringify({ content, verify: options?.verify }),
  });
}

export async function importCockpit(
  items: Array<{ source: CockpitSource; cockpitId: string }>,
  options?: { verify?: boolean; dataDir?: string },
): Promise<CockpitImportResult> {
  return apiFetch<CockpitImportResult>('/api/integrations/cockpit/import', {
    method: 'POST',
    body: JSON.stringify({
      items,
      verify: options?.verify,
      dataDir: options?.dataDir,
    }),
  });
}

export async function createProfile(data: CreateProfileInput): Promise<Profile> {
  return apiFetch<Profile>('/api/profiles', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function deleteProfile(name: string, purgeHome = false): Promise<{ ok: boolean }> {
  const query = purgeHome ? '?purgeHome=1' : '';
  return apiFetch<{ ok: boolean }>(`/api/profiles/${encodeURIComponent(name)}${query}`, {
    method: 'DELETE',
  });
}

export async function renameProfile(name: string, newName: string): Promise<Profile> {
  return apiFetch<Profile>(`/api/profiles/${encodeURIComponent(name)}/rename`, {
    method: 'POST',
    body: JSON.stringify({ newName }),
  });
}

export async function loginProfile(name: string): Promise<LoginSessionResponse> {
  return apiFetch<LoginSessionResponse>(`/api/profiles/${encodeURIComponent(name)}/login`, {
    method: 'POST',
  });
}

export interface WakeupResult {
  profile: string;
  ok: boolean;
  skipped?: string;
  results: Array<{ target: string; ok: boolean; message: string }>;
}

/** Đánh thức quota ngay (bỏ qua kiểm tra cửa sổ 5 giờ đang chạy). */
export async function wakeupProfile(name: string): Promise<WakeupResult> {
  return apiFetch<WakeupResult>(`/api/profiles/${encodeURIComponent(name)}/wakeup`, { method: 'POST' });
}

export async function checkProfile(name: string): Promise<CheckProfileResponse> {
  return apiFetch<CheckProfileResponse>(`/api/profiles/${encodeURIComponent(name)}/check`, {
    method: 'POST',
  });
}

export async function updateProfile(
  name: string,
  data: {
    enabled?: boolean | number;
    label?: string | null;
    notes?: string | null;
    priority?: number;
  },
): Promise<Profile> {
  return apiFetch<Profile>(`/api/profiles/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function markQuota(
  name: string,
  data: { family: string; seconds?: number; reason?: string },
): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/profiles/${encodeURIComponent(name)}/quota`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function deleteQuota(name: string, family: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/profiles/${encodeURIComponent(name)}/quota?family=${encodeURIComponent(family)}`,
    {
      method: 'DELETE',
    },
  );
}

export interface TaskQuery {
  project?: string;
  status?: string;
  derived?: string;
  search?: string;
  limit?: number;
  cursor?: string;
  offset?: number;
  sort?: 'createdAt' | 'updatedAt' | 'title' | 'slug' | 'statusChangedAt';
  order?: 'asc' | 'desc';
}

export function getTasks(): Promise<Task[]>;
export function getTasks(params: Omit<TaskQuery, 'limit'> & { limit?: undefined }): Promise<Task[]>;
export async function getTasks(params?: Omit<TaskQuery, 'limit'> & { limit?: undefined }): Promise<Task[]> {
  const query = new URLSearchParams();
  if (params?.project) query.set('project', params.project);
  if (params?.status) query.set('status', params.status);
  if (params?.derived) query.set('derived', params.derived);
  if (params?.search) query.set('search', params.search);
  if (params?.cursor) query.set('cursor', params.cursor);
  const qStr = query.toString();
  return apiFetch<Task[]>(`/api/tasks${qStr ? `?${qStr}` : ''}`);
}

export interface PageResponse<T> {
  items: T[];
  total: number;
  nextCursor: string | null;
}

export async function getEventHistoryPage(params: { limit: number; cursor?: string; offset?: number; taskId?: string }): Promise<PageResponse<EventItem>> {
  const query = new URLSearchParams({ limit: String(params.limit) });
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  if (params.taskId) query.set('taskId', params.taskId);
  return apiFetch<PageResponse<EventItem>>(`/api/events/history?${query.toString()}`);
}

export async function getTasksPage(params?: TaskQuery): Promise<PageResponse<Task>> {
  const query = new URLSearchParams();
  if (params?.project) query.set('project', params.project);
  if (params?.status) query.set('status', params.status);
  if (params?.derived) query.set('derived', params.derived);
  if (params?.search) query.set('search', params.search);
  query.set('limit', String(params?.limit ?? 20));
  if (params?.cursor) query.set('cursor', params.cursor);
  if (params?.offset !== undefined) query.set('offset', String(params.offset));
  if (params?.sort) query.set('sort', params.sort);
  if (params?.order) query.set('order', params.order);
  const response = await apiFetch<PageResponse<Task> | Task[]>(`/api/tasks?${query.toString()}`);
  return Array.isArray(response)
    ? { items: response, total: response.length, nextCursor: null }
    : response;
}

export async function getAllTasksPaged(params?: Omit<TaskQuery, 'limit' | 'cursor' | 'offset'>): Promise<Task[]> {
  const items: Task[] = [];
  let cursor: string | undefined;
  do {
    const page = await getTasksPage({ ...params, limit: 100, cursor });
    items.push(...page.items);
    cursor = page.nextCursor || undefined;
  } while (cursor);
  return items;
}

export async function getTaskGraph(params?: {
  project?: string;
  includeDone?: string | boolean;
}): Promise<TaskGraphResponse> {
  const query = new URLSearchParams();
  if (params?.project && params.project !== 'all') query.set('project', params.project);
  if (params?.includeDone !== undefined) query.set('includeDone', String(params.includeDone));
  const qStr = query.toString();
  return apiFetch<TaskGraphResponse>(`/api/tasks/graph${qStr ? `?${qStr}` : ''}`);
}

export async function getClaudeSessionsPage(params: { limit: number; offset?: number; cursor?: string; activeWithinMin?: number; sort?: 'lastAt' | 'title' | 'messages' | 'effectiveTokens'; order?: 'asc' | 'desc' }): Promise<PageResponse<ClaudeSession>> {
  const query = new URLSearchParams({ limit: String(params.limit), offset: String(params.offset ?? 0) });
  if (params.activeWithinMin !== undefined) query.set('activeWithinMin', String(params.activeWithinMin));
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.sort) query.set('sort', params.sort);
  if (params.order) query.set('order', params.order);
  return apiFetch<PageResponse<ClaudeSession>>(`/api/claude/sessions?${query.toString()}`);
}

export async function createTask(data: CreateTaskInput): Promise<Task> {
  return apiFetch<Task>('/api/tasks', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function createTaskFromError(data: CaptureTaskInput): Promise<Task> {
  return apiFetch<Task>('/api/tasks/from-error', { method: 'POST', body: JSON.stringify(data) });
}

/** Task API routes use project~slug; normalize legacy project/slug IDs first. */
export function toTaskRouteId(id: string): string {
  return id.replace('/', '~');
}

export async function getTask(id: string): Promise<TaskDetail> {
  return apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}`);
}

export async function getTaskTimeline(id: string): Promise<TaskTimelineItem[]> {
  return apiFetch<TaskTimelineItem[]>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/timeline`);
}

export async function updateTask(id: string, data: UpdateTaskInput): Promise<Task> {
  return apiFetch<Task>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function rerunChecks(id: string): Promise<{ passed: boolean; failed: string[] }> {
  return apiFetch<{ passed: boolean; failed: string[] }>(
    `/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/checks/rerun`,
    { method: 'POST' },
  );
}

export async function startTask(id: string): Promise<Task> {
  return apiFetch<Task>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/start`, {
    method: 'POST',
  });
}

export async function cancelTask(id: string, reason?: string): Promise<Task> {
  return apiFetch<Task>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason?.trim() || null, by: 'dashboard' }),
  });
}

export async function pauseTask(id: string): Promise<{ ok: boolean; paused: boolean }> {
  return apiFetch<{ ok: boolean; paused: boolean }>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/pause`, {
    method: 'POST',
  });
}

export async function resumeTask(id: string): Promise<{ ok: boolean; paused: boolean }> {
  return apiFetch<{ ok: boolean; paused: boolean }>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/resume`, {
    method: 'POST',
  });
}

export async function deleteTask(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}`, {
    method: 'DELETE',
  });
}

export interface TaskBatchPage { items: TaskBatch[]; total: number; nextCursor: string | null }

export async function getBatches(params?: { project?: string; status?: string }): Promise<TaskBatch[]> {
  const query = new URLSearchParams();
  if (params?.project && params.project !== 'all') query.set('project', params.project);
  if (params?.status && params.status !== 'all') query.set('status', params.status);
  const qStr = query.toString();
  return apiFetch<TaskBatch[]>(`/api/batches${qStr ? `?${qStr}` : ''}`);
}

export async function getBatchesPage(params: { project?: string; status?: string; limit: number; offset?: number; cursor?: string }): Promise<TaskBatchPage> {
  const query = new URLSearchParams({ limit: String(params.limit) });
  if (params.project && params.project !== 'all') query.set('project', params.project);
  if (params.status && params.status !== 'all') query.set('status', params.status);
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  return apiFetch<TaskBatchPage>(`/api/batches?${query.toString()}`);
}

export async function getBatch(id: string): Promise<TaskBatch & { tasks: Task[] }> {
  return apiFetch<TaskBatch & { tasks: Task[] }>(`/api/batches/${encodeURIComponent(id)}`);
}

export async function createBatch(data: CreateBatchInput): Promise<TaskBatch & { tasks: Task[] }> {
  return apiFetch<TaskBatch & { tasks: Task[] }>('/api/batches', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function dispatchBatch(id: string): Promise<{ ok: boolean; batchId: string; dispatchedCount: number }> {
  return apiFetch<{ ok: boolean; batchId: string; dispatchedCount: number }>(`/api/batches/${encodeURIComponent(id)}/dispatch`, {
    method: 'POST',
  });
}

export async function discardBatch(id: string): Promise<{ ok: boolean; batchId: string }> {
  return apiFetch<{ ok: boolean; batchId: string }>(`/api/batches/${encodeURIComponent(id)}/discard`, {
    method: 'POST',
  });
}

export async function addTaskToBatch(
  batchId: string,
  data: { slug: string; title: string; body?: string; level?: string; modelChain?: string[]; dependsOn?: string[] },
): Promise<Task> {
  return apiFetch<Task>(`/api/batches/${encodeURIComponent(batchId)}/tasks`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function removeTaskFromBatch(batchId: string, taskId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/batches/${encodeURIComponent(batchId)}/tasks/${encodeURIComponent(taskId)}`, {
    method: 'DELETE',
  });
}
export async function reviewTask(
  id: string,
  data: ReviewTaskInput,
): Promise<Task> {
  return apiFetch<Task>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/review`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function decideOpenProjectTicket(sourceId: string, wpId: number, action: 'do' | 'split' | 'ask' | 'skip' | 'manual', note?: string): Promise<{ action: string; taskIds: string[] }> {
  return apiFetch(`/api/tracker/${encodeURIComponent(sourceId)}/${wpId}/decision`, { method: 'POST', body: JSON.stringify({ action, note }) });
}
export async function submitOpenProjectTriageInput(sourceId: string, wpId: number, content: string): Promise<{ taskId: string }> {
  return apiFetch(`/api/tracker/${encodeURIComponent(sourceId)}/${wpId}/input`, { method: 'POST', body: JSON.stringify({ content }) });
}

export async function splitTask(id: string): Promise<{ ok: boolean; taskId: string; task: Task }> {
  return apiFetch<{ ok: boolean; taskId: string; task: Task }>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/split`, {
    method: 'POST',
  });
}

export async function retryTask(id: string, data?: RetryTaskInput): Promise<Task> {
  return apiFetch<Task>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/retry`, {
    method: 'POST',
    body: JSON.stringify(data || {}),
  });
}

export async function retryReviewer(id: string): Promise<Task> {
  return apiFetch<Task>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/review/retry-reviewer`, {
    method: 'POST',
  });
}

export async function retryTaskMerge(
  id: string,
  options?: { assignWorker?: boolean },
): Promise<{ ok: boolean; mergeResult?: unknown; mergeCommit?: string; assignedWorker?: boolean; files?: string[] }> {
  return apiFetch(
    `/api/tasks/${encodeURIComponent(id)}/merge/retry`,
    {
      method: 'POST',
      body: JSON.stringify(options || {}),
    },
  );
}

export async function publishTask(
  id: string,
  options?: { skipAudit?: boolean },
): Promise<{
  started?: boolean;
  ok?: boolean;
  error?: string;
  remote?: string;
  branch?: string;
  commit?: string;
  compareUrl?: string;
  skipped?: boolean;
  reason?: string;
  auditPassed?: boolean;
  auditSkipped?: boolean;
  auditFailed?: boolean;
  findings?: Array<{
    severity: 'P1' | 'P2' | 'P3';
    kind: string;
    file: string;
    line: number;
    detail: string;
  }>;
}> {
  return apiFetch(
    `/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/publish`,
    {
      method: 'POST',
      body: JSON.stringify(options || {}),
    },
  );
}

export async function deleteWorktree(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/worktree`, {
    method: 'DELETE',
  });
}

export async function getTaskLog(
  id: string,
  params?: { run?: string; tail?: number; scope?: string },
): Promise<string> {
  const query = new URLSearchParams();
  if (params?.run) query.set('run', params.run);
  if (params?.tail) query.set('tail', String(params.tail));
  if (params?.scope) query.set('scope', params.scope);
  const qStr = query.toString();
  return apiFetch<string>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/log${qStr ? `?${qStr}` : ''}`);
}

export async function getTaskRunsPage(
  id: string,
  params?: { limit?: number; offset?: number; cursor?: string },
): Promise<PageResponse<Run>> {
  const query = new URLSearchParams({ limit: String(params?.limit ?? 20) });
  if (params?.offset !== undefined) query.set('offset', String(params.offset));
  if (params?.cursor) query.set('cursor', params.cursor);
  return apiFetch<PageResponse<Run>>(`/api/tasks/${encodeURIComponent(toTaskRouteId(id))}/runs?${query.toString()}`);
}

export async function getProjectNotes(
  projectId: string,
  params?: { since?: number; runningOnly?: boolean; taskId?: string },
): Promise<TaskNote[]> {
  const query = new URLSearchParams();
  if (params?.since !== undefined) query.set('since', String(params.since));
  if (params?.runningOnly) query.set('runningOnly', 'true');
  if (params?.taskId) query.set('taskId', params.taskId);
  const qStr = query.toString();
  return apiFetch<TaskNote[]>(
    `/api/projects/${encodeURIComponent(projectId)}/notes${qStr ? `?${qStr}` : ''}`,
  );
}

export async function getTaskNotes(id: string): Promise<TaskNote[]> {
  const normalizedId = toTaskRouteId(id);
  return apiFetch<TaskNote[]>(`/api/tasks/${encodeURIComponent(normalizedId)}/notes`);
}

export async function createTaskNote(
  taskId: string,
  data: { content: string; kind?: 'note' | 'overlap' },
): Promise<TaskNote> {
  const normalizedId = toTaskRouteId(taskId);
  return apiFetch<TaskNote>(`/api/tasks/${encodeURIComponent(normalizedId)}/notes`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function getConfig(): Promise<SystemConfig> {
  return apiFetch<SystemConfig>('/api/config');
}

export async function updateConfig(data: Partial<SystemConfig>): Promise<SystemConfig> {
  return apiFetch<SystemConfig>('/api/config', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function shutdownHub(disable = false): Promise<{ ok: boolean; queued: number; reviewers: number }> {
  return apiFetch('/api/hub/shutdown', { method: 'POST', body: JSON.stringify({ disable }) });
}

export interface RestartState {
  draining: boolean;
  since: number | null;
  reason: string | null;
  timeoutAt: number | null;
  waitingFor: Array<{ taskId: string; kind: 'run' | 'check' | 'review'; startedAt: number }>;
}

export async function getRestartState(): Promise<RestartState> { return apiFetch('/api/system/restart'); }
export async function requestRestart(mode: 'when-idle' | 'now' = 'when-idle'): Promise<RestartState> {
  return apiFetch('/api/system/restart', { method: 'POST', body: JSON.stringify({ mode }) });
}
export async function cancelRestart(): Promise<RestartState> { return apiFetch('/api/system/restart', { method: 'DELETE' }); }

export async function uploadBrandingLogo(file: File): Promise<{ ok: boolean; logo: string }> {
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error || new Error(getActiveLocale() === 'en' ? 'Failed to read logo file' : 'Không thể đọc logo'));
    reader.readAsDataURL(file);
  });
  return apiFetch('/api/branding/logo', { method: 'PUT', body: JSON.stringify({ mimeType: file.type, data }) });
}

export async function getSavings(params?: {
  project?: string;
  since?: string;
  limit?: number;
  offset?: number;
  cursor?: string;
}): Promise<SavingsReport> {
  const query = new URLSearchParams();
  if (params?.project) query.set('project', params.project);
  if (params?.since) query.set('since', params.since);
  if (params?.limit !== undefined) query.set('limit', String(params.limit));
  if (params?.offset !== undefined) query.set('offset', String(params.offset));
  if (params?.cursor) query.set('cursor', params.cursor);
  const qStr = query.toString();
  return apiFetch<SavingsReport>(`/api/savings${qStr ? `?${qStr}` : ''}`);
}

export async function getDailyUsage(days = 7): Promise<DailyUsageReport> {
  const query = new URLSearchParams();
  if (days != null) query.set('days', String(days));
  const qStr = query.toString();
  return apiFetch<DailyUsageReport>(`/api/usage/daily${qStr ? `?${qStr}` : ''}`);
}

export interface TelegramChat {
  id: number;
  name: string;
  username?: string;
  kind?: 'chat' | 'group' | 'supergroup' | 'channel';
  projectId?: string;
}

export interface TelegramProjectTopic {
  chatId: number;
  threadId: number;
}

export interface TelegramStatus {
  enabled: boolean;
  hasToken: boolean;
  chats: TelegramChat[];
  allowedChatIds: number[];
  topicMode?: 'project' | 'department';
  projectTopics: Record<string, TelegramProjectTopic>;
  departmentTopics?: Record<string, TelegramProjectTopic>;
  notify: {
    reviewReady: boolean;
    failed: boolean;
    blocked: boolean;
    quotaAllExhausted: boolean;
    fallback: boolean;
    disk: boolean;
    taskDone: boolean;
    projectIdle: boolean;
    interrupted: boolean;
  };
}

export interface TelegramPairingCode {
  code: string;
  expiresInSec: number;
  enabled: boolean;
  allowedChatIds: number[];
  chats: TelegramChat[];
}

export async function getTelegramStatus(): Promise<TelegramStatus> {
  return apiFetch<TelegramStatus>('/api/telegram/status');
}

export async function putTelegramToken(token: string): Promise<{ hasToken: boolean }> {
  return apiFetch<{ hasToken: boolean }>('/api/telegram/token', {
    method: 'PUT',
    body: JSON.stringify({ token }),
  });
}

export async function testTelegram(): Promise<{
  ok: boolean;
  bot: { id: number; name: string; username?: string };
}> {
  return apiFetch('/api/telegram/test', { method: 'POST' });
}

export async function getTelegramPairingCode(refresh = false): Promise<TelegramPairingCode> {
  return apiFetch(`/api/telegram/pairing-code${refresh ? '?refresh=1' : ''}`);
}

export async function createTelegramPairCode(): Promise<TelegramPairingCode> {
  return apiFetch<TelegramPairingCode>('/api/telegram/pair-code', { method: 'POST' });
}

export async function removeTelegramChat(id: number): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/telegram/chats/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function createTelegramTopics(): Promise<Record<string, TelegramProjectTopic>> {
  return apiFetch<Record<string, TelegramProjectTopic>>('/api/telegram/topics/setup', { method: 'POST' });
}

export async function createTelegramProjectTopic(projectId: string): Promise<TelegramProjectTopic> {
  return apiFetch<TelegramProjectTopic>(`/api/telegram/projects/${encodeURIComponent(projectId)}/topic`, { method: 'POST' });
}

export async function createTelegramDepartmentTopic(departmentId: string): Promise<TelegramProjectTopic> {
  return apiFetch<TelegramProjectTopic>(`/api/telegram/departments/${encodeURIComponent(departmentId)}/topic`, { method: 'POST' });
}

export async function attachTelegramProjectChat(projectId: string, chatId: number): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/api/telegram/projects/${encodeURIComponent(projectId)}/chat`, {
    method: 'PUT', body: JSON.stringify({ chatId }),
  });
}

export async function updateTelegramConfig(data: {
  enabled?: boolean;
  topicMode?: 'project' | 'department';
  notify?: Partial<TelegramStatus['notify']>;
}): Promise<SystemConfig> {
  return apiFetch<SystemConfig>('/api/config', {
    method: 'PUT',
    body: JSON.stringify({ telegram: data }),
  });
}
