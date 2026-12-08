/**
 * 测试期调试与 trace 开关（均由服务端环境变量控制）。
 * - SEL_DEBUG_STUDENT_IDS：逗号或空白分隔的测试账号 UUID 白名单（放宽小时频控锁、设置页直显开发者开关）。
 * - SEL_DEBUG_TRACE_PAYLOAD：设为 '1' 时，/admin/traces 允许从学生目录 ai-raw.db 折叠查看脱敏请求与原始模型输出。
 * - SEL_TRACE_RETENTION_DAYS：ai-trace.db 保留天数（0–90 整数，默认 7，0 表示关闭 ai-trace.db 写入）。
 */
export const DEFAULT_TRACE_RETENTION_DAYS = 7;
const MAX_TRACE_RETENTION_DAYS = 90;

export function parseDebugStudentIds(raw = process.env.SEL_DEBUG_STUDENT_IDS): Set<string> {
  const ids = new Set<string>();
  if (!raw) return ids;
  for (const part of raw.split(/[,\s]+/)) {
    const clean = part.trim().toLowerCase();
    if (clean) ids.add(clean);
  }
  return ids;
}

export function isDebugStudent(
  studentId = process.env.SEL_STUDENT_ID,
  raw = process.env.SEL_DEBUG_STUDENT_IDS,
): boolean {
  const id = (studentId ?? '').trim().toLowerCase();
  if (!id) return false;
  return parseDebugStudentIds(raw).has(id);
}

export function isTracePayloadEnabled(raw = process.env.SEL_DEBUG_TRACE_PAYLOAD): boolean {
  return (raw ?? '').trim() === '1';
}

export function traceRetentionDays(raw = process.env.SEL_TRACE_RETENTION_DAYS): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TRACE_RETENTION_DAYS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_TRACE_RETENTION_DAYS
    ? parsed
    : DEFAULT_TRACE_RETENTION_DAYS;
}
