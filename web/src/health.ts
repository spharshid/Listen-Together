/** What the placeholder shell knows about the Rust server. */
export type ServerStatus = 'checking' | 'reachable' | 'unreachable';

export const HEALTH_URL = '/api/health';

/**
 * Asks the server whether it is up. Never throws: a refused connection, a
 * proxy error from the Vite dev server, a non-2xx answer or a timeout all
 * mean "not running yet" — the expected state before the server exists.
 */
export async function checkHealth(
  fetchFn: typeof fetch = fetch,
  timeoutMs = 4000,
): Promise<Exclude<ServerStatus, 'checking'>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(HEALTH_URL, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    return res.ok ? 'reachable' : 'unreachable';
  } catch {
    return 'unreachable';
  } finally {
    clearTimeout(timer);
  }
}
