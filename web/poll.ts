// Schedule after settlement: slow reads cannot overlap, and a closed view never
// receives a late update (even when the transport has already buffered a reply).
export function poll<T>(
  period: number,
  first: 'now' | 'later',
  read: (signal: AbortSignal) => Promise<T>,
  accept: (value: T, startedAt: number) => void,
  failed: () => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  async function tick() {
    const startedAt = performance.now();
    try {
      const value = await read(signal);
      if (!signal.aborted) accept(value, startedAt);
    } catch {
      if (!signal.aborted) failed();
    }
    if (!signal.aborted) timer = window.setTimeout(tick, period);
  }
  if (first === 'now') void tick();
  else timer = window.setTimeout(tick, period);
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
