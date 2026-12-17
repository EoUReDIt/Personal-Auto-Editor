/**
 * Keeps the local server private by default.
 *
 * The server holds your GEMINI_API_KEY and can call AI endpoints for you, and it has
 * no login. So it should only answer requests from this computer unless you opt in.
 *
 * - HOST (default 127.0.0.1) decides which network address the server listens on.
 *   Set HOST=0.0.0.0 only when you really want other devices (or a container) to reach it.
 * - Every request's Host header must be one of the allowed names. This blocks other
 *   devices on your network, and blocks "DNS rebinding" tricks where a web page you
 *   visit points its own domain name at 127.0.0.1 to talk to this server.
 *   Allowed by default: localhost, 127.0.0.1 and [::1]. Add more with
 *   ALLOWED_HOSTS=192.168.1.20,editor.example.lan (comma separated, no ports).
 * - A request that says it came from a web page (Origin header) must come from the
 *   same address it was sent to, so other websites can't call the API from your browser.
 */

export const DEFAULT_HOST = '127.0.0.1';

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '::1'];

export interface HostGuardConfig {
  /** Lower-case host names (no port, no brackets) that may reach the server. */
  allowedHostnames: Set<string>;
}

export interface HostGuardRequest {
  host?: string;
  origin?: string;
}

export type HostGuardResult = { ok: true } | { ok: false; reason: string };

export function isLoopbackHost(host: string): boolean {
  const name = normalizeHostname(host);
  return LOOPBACK_HOSTNAMES.includes(name) || /^127\.\d+\.\d+\.\d+$/.test(name);
}

/** Strips a port and IPv6 brackets: "[::1]:3000" -> "::1", "Localhost:3000" -> "localhost". */
export function normalizeHostname(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value.slice(1) : value.slice(1, end);
  }
  // A bare IPv6 address has more than one colon and no port to strip.
  if ((value.match(/:/g) ?? []).length === 1) {
    value = value.slice(0, value.indexOf(':'));
  }
  return value.replace(/\.$/, '');
}

export function buildHostGuardConfig(env: { ALLOWED_HOSTS?: string }): HostGuardConfig {
  const allowedHostnames = new Set(LOOPBACK_HOSTNAMES);
  for (const entry of (env.ALLOWED_HOSTS ?? '').split(',')) {
    const name = normalizeHostname(entry);
    if (name) allowedHostnames.add(name);
  }
  return { allowedHostnames };
}

export function checkHostGuard(req: HostGuardRequest, config: HostGuardConfig): HostGuardResult {
  if (!req.host) {
    return { ok: false, reason: 'Missing Host header.' };
  }
  const hostname = normalizeHostname(req.host);
  if (!config.allowedHostnames.has(hostname) && !isLoopbackHost(hostname)) {
    return {
      ok: false,
      reason: `Host "${hostname}" is not allowed. Add it to ALLOWED_HOSTS in .env if you meant to open the editor from another device.`,
    };
  }

  if (req.origin) {
    if (req.origin === 'null') {
      return { ok: false, reason: 'Requests from sandboxed pages or local files are not allowed.' };
    }
    let originHost: string;
    try {
      originHost = new URL(req.origin).host;
    } catch {
      return { ok: false, reason: 'Malformed Origin header.' };
    }
    if (originHost.toLowerCase() !== req.host.trim().toLowerCase()) {
      return { ok: false, reason: 'Requests from other websites are not allowed.' };
    }
  }

  return { ok: true };
}
