import fs from 'fs';
import os from 'os';
import path from 'path';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogSource = 'server' | 'client' | 'installer';

export interface RunLogEntry {
  id: string;
  timestamp: string;
  source: LogSource;
  category: string;
  level: LogLevel;
  mode?: string;
  dry_run?: boolean;
  provider_mode?: string;
  summary: string;
  details?: Record<string, unknown>;
}

export interface RunLogDocument {
  app: string;
  schema_version: string;
  log_file: string;
  created_at: string;
  updated_at: string;
  environment: {
    platform: string;
    arch: string;
    node_version: string;
    cwd: string;
  };
  summary: {
    total_events: number;
    completed_runs: number;
    blocked_runs: number;
    error_count: number;
    last_mode: string | null;
    last_provider: string | null;
    total_tokens_in: number;
    total_tokens_out: number;
  };
  entries: RunLogEntry[];
}

const MAX_LOG_ENTRIES = 500;
const SENSITIVE_KEY_PATTERN = /(api[_-]?key|authorization|secret|password|bearer|credential)/i;

let writeQueue: Promise<unknown> = Promise.resolve();

export function getRunLogFilePath(): string {
  return path.join(process.cwd(), 'run-log.json');
}

function sanitizeDetails(value: unknown, depth = 0): unknown {
  if (depth > 5 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 2000 ? `${value.slice(0, 2000)}... [truncated]` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeDetails(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeDetails(val, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function createEmptyLogDocument(logFile: string): RunLogDocument {
  const now = new Date().toISOString();
  return {
    app: 'Personal Auto Editor',
    schema_version: '1.0',
    log_file: logFile,
    created_at: now,
    updated_at: now,
    environment: {
      platform: os.platform(),
      arch: os.arch(),
      node_version: process.version,
      cwd: process.cwd(),
    },
    summary: {
      total_events: 0,
      completed_runs: 0,
      blocked_runs: 0,
      error_count: 0,
      last_mode: null,
      last_provider: null,
      total_tokens_in: 0,
      total_tokens_out: 0,
    },
    entries: [],
  };
}

function readExistingLogSync(logFile: string): RunLogDocument {
  if (!fs.existsSync(logFile)) {
    return createEmptyLogDocument(logFile);
  }
  try {
    const raw = fs.readFileSync(logFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RunLogDocument>;
    const base = createEmptyLogDocument(logFile);
    return {
      ...base,
      created_at: typeof parsed.created_at === 'string' ? parsed.created_at : base.created_at,
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : base.updated_at,
      summary: {
        ...base.summary,
        ...(parsed.summary ?? {}),
      },
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    };
  } catch {
    // If existing JSON is corrupted, preserve backup and start fresh cleanly
    try {
      fs.copyFileSync(logFile, `${logFile}.corrupt.${Date.now()}.bak`);
    } catch {
      // Ignore backup failure
    }
    return createEmptyLogDocument(logFile);
  }
}

function writeLogAtomicSync(logFile: string, doc: RunLogDocument): void {
  const serialized = `${JSON.stringify(doc, null, 2)}\n`;
  const tmpFile = `${logFile}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpFile, serialized, 'utf8');
    fs.renameSync(tmpFile, logFile);
  } catch {
    // Fallback for Windows file-lock rename quirks
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // Ignore cleanup error
    }
    fs.writeFileSync(logFile, serialized, 'utf8');
  }
}

export interface AppendRunLogInput {
  source: LogSource;
  category: string;
  level: LogLevel;
  mode?: string;
  dry_run?: boolean;
  provider_mode?: string;
  summary: string;
  details?: Record<string, unknown>;
  tokensIn?: number;
  tokensOut?: number;
  runOutcome?: 'completed' | 'blocked' | 'error';
}

export function appendRunLog(input: AppendRunLogInput): Promise<RunLogDocument> {
  const task = writeQueue.then(() => {
    const logFile = getRunLogFilePath();
    const doc = readExistingLogSync(logFile);
    const now = new Date().toISOString();

    const entry: RunLogEntry = {
      id: `log_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: now,
      source: input.source,
      category: input.category,
      level: input.level,
      mode: input.mode,
      dry_run: input.dry_run,
      provider_mode: input.provider_mode,
      summary: input.summary,
      details: input.details
        ? (sanitizeDetails(input.details) as Record<string, unknown>)
        : undefined,
    };

    doc.updated_at = now;
    doc.log_file = logFile;
    doc.environment = {
      platform: os.platform(),
      arch: os.arch(),
      node_version: process.version,
      cwd: process.cwd(),
    };

    doc.summary.total_events += 1;
    if (input.runOutcome === 'completed') doc.summary.completed_runs += 1;
    if (input.runOutcome === 'blocked') doc.summary.blocked_runs += 1;
    if (input.level === 'error' || input.runOutcome === 'error') {
      doc.summary.error_count += 1;
    }
    if (input.mode) doc.summary.last_mode = input.mode;
    if (input.provider_mode) doc.summary.last_provider = input.provider_mode;
    if (typeof input.tokensIn === 'number' && input.tokensIn > 0) {
      doc.summary.total_tokens_in += input.tokensIn;
    }
    if (typeof input.tokensOut === 'number' && input.tokensOut > 0) {
      doc.summary.total_tokens_out += input.tokensOut;
    }

    doc.entries.push(entry);
    if (doc.entries.length > MAX_LOG_ENTRIES) {
      doc.entries = doc.entries.slice(doc.entries.length - MAX_LOG_ENTRIES);
    }

    writeLogAtomicSync(logFile, doc);
    return doc;
  });

  writeQueue = task.catch(() => undefined);
  return task;
}

export function readRunLog(): Promise<RunLogDocument> {
  const task = writeQueue.then(() => {
    const logFile = getRunLogFilePath();
    const doc = readExistingLogSync(logFile);
    if (!fs.existsSync(logFile)) {
      writeLogAtomicSync(logFile, doc);
    }
    return doc;
  });
  writeQueue = task.catch(() => undefined);
  return task;
}

export function resetRunLog(): Promise<RunLogDocument> {
  const task = writeQueue.then(() => {
    const logFile = getRunLogFilePath();
    const fresh = createEmptyLogDocument(logFile);
    writeLogAtomicSync(logFile, fresh);
    return fresh;
  });
  writeQueue = task.catch(() => undefined);
  return task;
}
