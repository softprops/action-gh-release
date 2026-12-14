import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';

import { replacementLimit, type ReplacementGate } from './replacement';

const FILES = replacementLimit;
const MAX_SMALL = 16 * 1024;
const REQUESTS = 96;

// Allow space for the runtime, file reads and idle sockets on both API and upload origins.
export function requestBudget(): Promise<number> {
  if (process.availableMemory() < 128 * 1024 * 1024) return Promise.resolve(FILES);
  if (process.platform === 'win32') return Promise.resolve(REQUESTS);
  // Read the inherited POSIX soft limit while discovery is in flight. No user
  // input or credentials enter the subprocess. Unknown limits stay conservative.
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', 'ulimit -n'], { env: {}, timeout: 1000 }, (error, stdout) => {
      const soft = stdout.trim();
      resolve(
        !error && (soft === 'unlimited' || Number(soft) >= 2 * REQUESTS + 48) ? REQUESTS : FILES,
      );
    });
  });
}

export type Snapshot = (path: string, replacing: boolean) => Promise<Buffer<ArrayBuffer>>;

// Discovery sizes are scheduling hints only. Never allocate past the bound or
// delete a replacement if a file changed class or could not be read in full.
async function snapshot(path: string) {
  const handle = await open(path);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_SMALL)
      throw new Error(`Asset changed during preparation: ${path}`);
    const data = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) throw new Error(`Unexpected end of file uploading ${path}`);
      offset += bytesRead;
    }
    return data;
  } finally {
    await handle.close();
  }
}

export async function uploadQueue(
  files: string[],
  sizes: ReadonlyMap<string, number>,
  ordered: boolean,
  publish: (path: string, read?: Snapshot) => Promise<void>,
  budget?: Promise<number>,
  admission?: ReplacementGate,
): Promise<void> {
  let failure: { error: unknown } | undefined;
  const small: string[] = [];
  const streams: string[] = [];
  for (const path of files) {
    if (!ordered && (sizes.get(path) ?? Infinity) <= MAX_SMALL) small.push(path);
    else streams.push(path);
  }
  const waiting: Array<() => void> = [];
  let available = FILES;
  let nextSmall = 0;
  let nextStream = 0;
  const requests =
    small.length + Math.min(FILES, streams.length) > FILES
      ? await (budget ?? requestBudget())
      : FILES;

  async function worker(index: number) {
    // A replacement keeps its lease through receipt validation. Failed
    // operations remain unresolved in the admission gate after workers drain.
    let held = false;
    function release() {
      if (!held) return;
      held = false;
      const resume = waiting.shift();
      if (resume) resume();
      else available++;
    }
    function acquire() {
      held = true;
      if (available) {
        available--;
        return;
      }
      return new Promise<void>((resume) => waiting.push(resume));
    }
    function checkFailure() {
      if (failure) throw failure.error;
      admission?.ensureOpen();
    }
    const read: Snapshot = async (path, replacing) => {
      if (!held) await acquire();
      checkFailure();
      const data = await snapshot(path);
      checkFailure();
      if (!replacing) release();
      return data;
    };
    while (!failure && !admission?.closed) {
      // Prefer both classes, then lend idle capacity to the remaining class.
      // Only the first eight workers can own streams.
      const stream =
        index < FILES &&
        nextStream < streams.length &&
        (index < FILES - 2 || nextSmall === small.length);
      try {
        if (stream) {
          const path = streams[nextStream++];
          const wait = acquire();
          if (wait) await wait;
          checkFailure();
          await publish(path);
        } else if (nextSmall < small.length) {
          await publish(small[nextSmall++], read);
        } else return;
      } catch (error) {
        // A queued request denied by the gate must not mask the provider's
        // error while its response body is still being read.
        if (!admission?.isSuspension(error)) failure ??= { error };
        admission?.stop();
      } finally {
        release();
      }
    }
  }
  const limit = ordered ? 1 : Math.min(requests, small.length + Math.min(FILES, streams.length));
  await Promise.all(Array.from({ length: limit }, (_, i) => worker(i)));
  if (failure) throw failure.error;
  admission?.ensureOpen();
}
