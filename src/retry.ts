import { inspect } from 'node:util';
import { asRecord, getErrorStatus } from './api-errors';
// Retry only explicitly selected reads. Never replay a stream or mutation through a client hook.
function readDelay(error: unknown, attempt: number): number | undefined {
  const status = getErrorStatus(error);
  const headers = asRecord(asRecord(asRecord(error)?.response)?.headers);
  const after = headers?.['retry-after'];
  const exhausted = headers?.['x-ratelimit-remaining'] === '0';
  const limited = status === 429 || (status === 403 && (exhausted || after !== undefined));
  if (!limited && ![500, 502, 503, 504].includes(status ?? 0)) return;
  const backoff = 250 * 2 ** (attempt - 1);
  if (typeof after === 'string') {
    const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
    return Number.isFinite(ms) ? Math.max(ms, backoff) : undefined;
  }
  if (exhausted) {
    const reset = Number(headers?.['x-ratelimit-reset']) * 1000;
    return Number.isFinite(reset) ? Math.max(reset - Date.now(), backoff) : undefined;
  }
  // Without server guidance, avoid hammering a secondary rate limit.
  return limited ? undefined : backoff;
}

export async function readWithBackoff<T>(
  read: () => Promise<T>,
  attempts = 3,
  operation?: string,
): Promise<T> {
  const deadline = performance.now() + 10000;
  let cause: unknown;
  let count = 0;
  while (count < attempts) {
    count++;
    try {
      return await read();
    } catch (error) {
      cause = error;
      const delay = readDelay(error, count);
      if (delay === undefined) throw error;
      if (count >= attempts || performance.now() + delay >= deadline) break;
      await sleep(delay);
      if (performance.now() >= deadline) break;
    }
  }
  if (!operation) throw cause;
  throw new RetryExhaustedError(operation, count, getErrorStatus(cause), cause);
}

// Only explicitly retryable failures enter the loop. Permanent errors propagate unchanged.
export class RetryFailure {
  constructor(readonly cause: unknown) {}
}

export class RetryExhaustedError extends Error {
  constructor(
    readonly operation: string,
    readonly attempts: number,
    readonly status: number | undefined,
    cause: unknown,
  ) {
    const detail = status === undefined ? '' : ` (HTTP ${status})`;
    super(`${operation} failed after ${attempts} attempt${attempts === 1 ? '' : 's'}${detail}.`, {
      cause,
    });
    this.name = 'RetryExhaustedError';
  }

  // Node normally prints the entire cause, including Octokit request and response data.
  [inspect.custom]() {
    return this.stack;
  }
}

export async function withRetries<T>(
  operation: string,
  maxAttempts: number,
  run: (remaining: number) => Promise<T | RetryFailure>,
): Promise<T> {
  let attempts = 0;
  let cause: unknown;
  let status: number | undefined;
  while (attempts < maxAttempts) {
    const result = await run(maxAttempts - attempts);
    if (!(result instanceof RetryFailure)) return result;

    attempts++;
    cause = result.cause;
    const code = getErrorStatus(cause);
    status =
      code !== undefined && Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined;
    if (attempts < maxAttempts) {
      const detail = status === undefined ? '' : ` (HTTP ${status})`;
      console.warn(
        `${operation} failed${detail}; retrying (attempt ${attempts + 1}/${maxAttempts})`,
      );
    }
  }
  throw new RetryExhaustedError(operation, attempts, status, cause);
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
