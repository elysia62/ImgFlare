/** Coalesce bursts and serialize rebuilds, including changes during a build. */
export type Change = 'assets' | 'worker' | 'migrations';

export function rebuildQueue(
  rebuild: (changes: ReadonlySet<Change>) => Promise<void>,
  onError: (error: unknown) => void = console.error,
  delay = 150,
) {
  const pending = new Set<Change>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let stopped = false;
  async function drain() {
    if (running || stopped) return;
    running = true;
    while (pending.size && !stopped) {
      const changes = new Set(pending);
      pending.clear();
      try { await rebuild(changes); } catch (error) { onError(error); }
    }
    running = false;
  }
  return {
    change(kind: Change) {
      if (stopped) return;
      pending.add(kind);
      clearTimeout(timer);
      timer = setTimeout(() => void drain(), delay);
    },
    stop() { stopped = true; pending.clear(); clearTimeout(timer); },
  };
}
