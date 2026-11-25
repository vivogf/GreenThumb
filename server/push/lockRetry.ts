/**
 * Bounded retry for transaction sections that can lose a bounded lock wait.
 * postgres-js surfaces the server SQLSTATE at err.code (verified live against staging:
 * 55P03 appears at top level, no drizzle wrapping).
 *
 * Retrying lock contention is safe for sections that never partially apply (one transaction)
 * and whose effect cannot become wrong while waiting — for the logout cleanup the rows cannot
 * legitimately reappear because the caller's session is already destroyed. Do NOT reuse this
 * helper for sections whose inputs can go stale between attempts.
 */
export function isLockContention(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  // 55P03 lock_not_available (incl. lock_timeout), 40P01 deadlock_detected.
  return code === "55P03" || code === "40P01";
}

export async function retryOnLockContention<T>(
  fn: () => Promise<T>,
  opts?: { maxAttempts?: number; sleep?: (ms: number) => Promise<void> },
): Promise<T> {
  const maxAttempts = opts?.maxAttempts ?? 3;
  const sleep = opts?.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isLockContention(err) || attempt >= maxAttempts) throw err;
      await sleep(200 * attempt);
    }
  }
}
