import fs from 'node:fs';
import { codexHomeFor, codexSessionExists, codexSessionIdFromLog } from './engines/index.js';

/** A session older than this has drifted too far from the worktree to be worth continuing. */
export const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ResumeRun {
  engine: string;
  profileName: string;
  kind?: string;
  startedAt: string;
  endedAt: string | null;
  logPath: string | null;
}

/** Runs store SQLite `datetime('now')` (UTC, no zone) or ISO strings. */
export function parseRunTime(value: string | null | undefined): Date | undefined {
  if (!value) return undefined;
  const iso = /[TZ+]/.test(value.slice(10)) ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Reads the first part of a log, where Codex prints its session header. */
function readLogHead(logPath: string, bytes = 16_384): string {
  const fd = fs.openSync(logPath, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The Codex session a retry of this task can continue, or undefined to start cold. Only the last
 * worker run counts, and only when it ran on the same Codex profile (sessions live in that
 * profile's CODEX_HOME), ended within RESUME_MAX_AGE_MS and Codex still keeps its rollout.
 */
export function codexResumeSession(
  runs: ResumeRun[],
  profile: { name: string; engine?: string; home?: string | null },
  now = new Date(),
  readLog: (logPath: string) => string = readLogHead,
): string | undefined {
  const last = [...runs].reverse().find((run) => (run.kind ?? 'worker') === 'worker');
  if (!last || last.engine !== 'codex' || last.profileName !== profile.name || !last.logPath) return undefined;
  const ended = parseRunTime(last.endedAt) || parseRunTime(last.startedAt);
  if (!ended || now.getTime() - ended.getTime() > RESUME_MAX_AGE_MS) return undefined;
  let sessionId: string | undefined;
  try {
    sessionId = codexSessionIdFromLog(readLog(last.logPath));
  } catch {
    return undefined;
  }
  if (!sessionId) return undefined;
  const started = parseRunTime(last.startedAt) || ended;
  return codexSessionExists(codexHomeFor(profile), sessionId, started, now) ? sessionId : undefined;
}

/**
 * Prompt for a resumed session. The session already holds the worker protocol and the task, so
 * only what changed is sent: task.md may carry new review or check feedback.
 */
export const RESUME_PROMPT = [
  'Tiếp tục task này trong cùng phiên làm việc trước.',
  'Đọc lại `.agenthub/task.md`: đề bài có thể đã được bổ sung feedback review hoặc kết quả checks thất bại.',
  'Kiểm tra git log/status, làm tiếp phần còn thiếu, không làm lại phần đã xong.',
  'Giao thức worker của lượt trước vẫn áp dụng: chỉ tạo `.agenthub/DONE` hoặc `.agenthub/BLOCKED` ở bước cuối cùng.',
].join('\n');
