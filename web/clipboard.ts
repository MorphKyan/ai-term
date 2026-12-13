import { useCallback, useState } from 'react';

export function useClipboard() {
  const [result, setResult] = useState<{ ok?: boolean; message?: string }>();
  const clear = useCallback(() => setResult(undefined), []);
  const copy = useCallback(async (text: string, success: string | undefined, failure: string) => {
    // Navigation, changed content or another copy retires this exact attempt.
    const pending = {};
    setResult(pending);
    let ok = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      ok = false;
    }
    setResult((current) =>
      current === pending ? { ok, message: ok ? success : failure } : current,
    );
  }, []);
  return { copy, clear, result, pending: result && result.ok === undefined };
}
