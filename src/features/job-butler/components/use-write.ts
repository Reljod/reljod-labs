"use client";

import { useCallback, useState } from "react";

/**
 * A write button's state: disabled while it runs, and the error shown where
 * it was clicked. `run` resolves to an error message, or null.
 */
export function useWrite() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (write: () => Promise<string | null>) => {
    setPending(true);
    setError(null);
    try {
      const failure = await write();
      setError(failure);
      return failure;
    } finally {
      setPending(false);
    }
  }, []);
  return { pending, error, run };
}
