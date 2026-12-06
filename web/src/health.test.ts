import { describe, expect, it } from 'vitest';
import { checkHealth, HEALTH_URL } from './health';

const respond = (status: number): typeof fetch => async () => new Response(null, { status });

describe('checkHealth', () => {
  it('reports reachable on a 2xx answer', async () => {
    let asked = '';
    const fetchFn: typeof fetch = async (input) => {
      asked = String(input);
      return new Response('{"status":"ok"}', { status: 200 });
    };
    expect(await checkHealth(fetchFn)).toBe('reachable');
    expect(asked).toBe(HEALTH_URL);
  });

  it('reports unreachable when the dev proxy cannot reach the server', async () => {
    expect(await checkHealth(respond(502))).toBe('unreachable');
    expect(await checkHealth(respond(500))).toBe('unreachable');
  });

  it('reports unreachable instead of throwing on a network error', async () => {
    const fetchFn: typeof fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await checkHealth(fetchFn)).toBe('unreachable');
  });

  it('gives up after the timeout', async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    expect(await checkHealth(hang, 10)).toBe('unreachable');
  });
});
