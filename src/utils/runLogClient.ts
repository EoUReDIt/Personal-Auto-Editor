export interface ClientRunLogPayload {
  category: string;
  level: 'info' | 'warn' | 'error';
  mode: string;
  dry_run: boolean;
  provider_mode: string;
  summary: string;
  runOutcome?: 'completed' | 'blocked' | 'error';
  tokensIn?: number;
  tokensOut?: number;
  details?: Record<string, unknown>;
}

export interface RunLogSnapshot {
  app: string;
  schema_version: string;
  log_file: string;
  created_at: string;
  updated_at: string;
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
  entries: Array<{
    id: string;
    timestamp: string;
    source: string;
    category: string;
    level: string;
    mode?: string;
    dry_run?: boolean;
    provider_mode?: string;
    summary: string;
    details?: Record<string, unknown>;
  }>;
}

export async function recordClientRunLog(payload: ClientRunLogPayload): Promise<void> {
  try {
    await fetch('/api/logs/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-blocking: never interrupt local studio workflow if server is unreachable
  }
}

export async function fetchRunLog(): Promise<RunLogSnapshot | null> {
  try {
    const res = await fetch('/api/logs');
    if (!res.ok) return null;
    return (await res.json()) as RunLogSnapshot;
  } catch {
    return null;
  }
}

export async function clearServerRunLog(): Promise<RunLogSnapshot | null> {
  try {
    const res = await fetch('/api/logs', { method: 'DELETE' });
    if (!res.ok) return null;
    return (await res.json()) as RunLogSnapshot;
  } catch {
    return null;
  }
}

export async function downloadRunLogFile(): Promise<boolean> {
  const snapshot = await fetchRunLog();
  if (!snapshot) return false;
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'run-log.json';
  a.click();
  URL.revokeObjectURL(url);
  return true;
}
