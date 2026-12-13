// Coming back may mean restoring a cached page, reconnecting, or simply selecting the tab.
export function onVisibleResume(task: () => void) {
  const controller = new AbortController();
  const resume = () => {
    if (!document.hidden) task();
  };
  const options = { signal: controller.signal };
  document.addEventListener('visibilitychange', resume, options);
  window.addEventListener('pageshow', resume, options);
  window.addEventListener('online', resume, options);
  return () => controller.abort();
}
