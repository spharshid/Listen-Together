/** Two interlocking rings — coral (YouTube / action) and lilac (Library). */
export function Logo({ className }: { className?: string }) {
  return (
    <svg className={className} width="30" height="22" viewBox="0 0 30 22" aria-hidden="true">
      <circle cx="11" cy="11" r="9" fill="none" className="stroke-accent" strokeWidth="3" />
      <circle cx="19" cy="11" r="9" fill="none" className="stroke-library" strokeWidth="3" />
    </svg>
  );
}
