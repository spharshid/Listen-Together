import { useCallback, useEffect, useState } from 'react';
import { Logo } from './Logo';
import { checkHealth, type ServerStatus } from './health';

const STATUS_TEXT: Record<ServerStatus, string> = {
  checking: 'Checking the server…',
  reachable: 'Server reachable',
  unreachable: 'Server not running yet',
};

const DOT_CLASS: Record<ServerStatus, string> = {
  checking: 'bg-dim',
  reachable: 'bg-ok',
  unreachable: 'bg-accent',
};

export function App({ initialStatus = 'checking' }: { initialStatus?: ServerStatus }) {
  const [status, setStatus] = useState<ServerStatus>(initialStatus);

  const probe = useCallback(async () => {
    setStatus('checking');
    setStatus(await checkHealth());
  }, []);

  // Probe on load and whenever the tab regains focus — not on a timer, because
  // every failed request makes the Vite dev proxy log a stack trace.
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const next = await checkHealth();
      if (!cancelled) setStatus(next);
    };
    const onFocus = () => void run();
    void run();
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-6 px-6 text-center">
      <div className="flex items-center gap-3">
        <Logo className="h-11 w-auto" />
        <h1 className="text-4xl">Listen Together</h1>
      </div>
      <p className="text-muted">The same moment on every device.</p>
      <div className="flex flex-wrap items-center justify-center gap-3">
        <p
          className="bg-surface-1 inline-flex items-center gap-2 rounded-full px-4 py-1.5 text-sm"
          role="status"
          aria-live="polite"
        >
          <span className={`size-2 rounded-full ${DOT_CLASS[status]}`} aria-hidden="true" />
          <span>{STATUS_TEXT[status]}</span>
        </p>
        {status === 'unreachable' && (
          <button
            type="button"
            onClick={() => void probe()}
            className="border-line hover:bg-surface-2 min-h-9 rounded-[10px] border px-3 text-sm font-medium transition-colors"
          >
            Check again
          </button>
        )}
      </div>
    </main>
  );
}
