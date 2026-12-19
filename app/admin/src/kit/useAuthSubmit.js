import { useState } from "react";

export function useAuthSubmit(onError) {
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const run = (fn) => async (values) => {
    setError(null);
    setBusy(true);
    try {
      await fn(values);
    } catch (err) {
      setError(err?.line ?? String(err));
      onError?.(err);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}
