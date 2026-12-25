import { defaults } from '@actions/github/lib/utils';
import { getErrorMessage, getErrorStatus } from './api-errors';

export const replacementLimit = 8;

type Target = { owner: string; repo: string; release_id: number; asset_id: number };
type Pending =
  'deleting' | 'delete unconfirmed' | 'deleted; upload unconfirmed' | 'awaiting inventory';

// Scope the gate to one publication. Do not install process-global Undici hooks
// or replace the proxy-aware transport supplied by the Actions toolkit.
export class ReplacementGate {
  private readonly pending = new Map<number, Pending>();
  private readonly suspended = new Error(
    'Asset mutation suspended; inspect the release before rerunning',
  );
  private readonly authorized = new Set<number>();
  private releaseId?: number;
  private repository?: string;
  private stopped = false;
  private throttled = false;

  get closed() {
    return this.stopped;
  }
  stop() {
    this.stopped = true;
  }
  ensureOpen() {
    if (this.closed) throw this.suspended;
  }
  // Labels are optional: a throttled one must not discard verified uploads. It is
  // still quota evidence, so refuse later deletions, and only then fail the run.
  private admitDeletion() {
    if (this.throttled && !this.stopped) {
      this.suspended.message =
        'GitHub rate limited an asset label update, so the remaining replacements were not started. Their original assets are unchanged. Rerun after the limit resets.';
      this.stop();
    }
    this.ensureOpen();
  }

  authorize(repository: string, releaseId: number, ids: Iterable<number>) {
    this.repository = repository;
    this.releaseId = releaseId;
    for (const id of ids) this.authorized.add(id);
  }

  // Octokit reads response bodies before rejecting its promise. Stop admission
  // at headers, but let Octokit deliver the original diagnostic to the worker.
  request(kind: 'upload' | 'delete' | 'fallback' | 'label') {
    const transport: typeof fetch = defaults.request?.fetch ?? fetch;
    const destructive = kind === 'delete' || kind === 'fallback';
    return {
      fetch: async (url: string, options: RequestInit) => {
        if (destructive) this.admitDeletion();
        if (kind === 'label' && this.throttled) throw new Error('Skipped after a rate limit');
        try {
          const response = await transport(url, options);
          const probing = kind === 'delete' && response.status === 404;
          const quota =
            response.status === 429 ||
            (response.status === 403 &&
              (response.headers.has('retry-after') ||
                response.headers.get('x-ratelimit-remaining') === '0'));
          if (kind === 'label') this.throttled ||= quota;
          else if (
            quota ||
            (!probing && (!response.ok || (kind === 'upload' && response.status !== 201)))
          )
            this.stop();
          return response;
        } catch (error) {
          if (kind !== 'label') this.stop();
          if (error instanceof Error && getErrorMessage(error.cause) === 'unexpected redirect')
            throw new Error(
              'The server redirected this request, and the action did not follow it. If the repository was renamed or moved, set repository to its current name.',
              { cause: error },
            );
          throw error;
        }
      },
      redirect: 'error' as const,
    };
  }

  isSuspension(error: unknown) {
    return error === this.suspended || (error instanceof Error && error.cause === this.suspended);
  }

  async remove(target: Target, send: () => Promise<void>) {
    this.admitDeletion();
    const id = target.asset_id;
    if (
      this.pending.size >= replacementLimit ||
      this.releaseId !== target.release_id ||
      this.repository !== `${target.owner}/${target.repo}` ||
      !this.authorized.delete(id)
    ) {
      this.stop();
      throw new Error(`Refusing unplanned release asset deletion: ${id}`);
    }
    this.pending.set(id, 'deleting');
    try {
      await send();
      this.pending.set(id, 'deleted; upload unconfirmed');
    } catch (error) {
      this.stop();
      const status = getErrorStatus(error);
      if (this.isSuspension(error) || (status && status >= 400 && status < 500 && status !== 408))
        this.pending.delete(id);
      else this.pending.set(id, 'delete unconfirmed');
      throw error;
    }
  }

  received(id: number, verified: boolean) {
    if (verified) this.pending.delete(id);
    else this.pending.set(id, 'awaiting inventory');
  }

  reconciled() {
    this.pending.clear();
  }

  warnUnresolved() {
    if (!this.pending.size) return;
    const ids = [...this.pending].map(([id, state]) => `${id} (${state})`).join(', ');
    console.warn(
      `Release ${this.releaseId}: unresolved replacement of original asset IDs ${ids}. Inspect the current inventory and verify bytes before rerunning; a failed request may have committed.`,
    );
  }
}
