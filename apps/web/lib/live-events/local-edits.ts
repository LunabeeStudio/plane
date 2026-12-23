/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/**
 * the user's own work item edits, as the live applier needs to see them.
 *
 * A local edit (a drag, a property change in the peek, a quick action) updates the board optimistically and
 * then PATCHes the server. Until the PATCH has been processed, any server read of that work item (a
 * per-item live fetch, the peek refresh, or a full list refetch) can return the state from before the edit
 * and would move the card back. This module counts the edits so readers can tell:
 *
 * - seq(): a counter that moves on every local list change (optimistic updates, reverts, creates, deletes);
 *   a full refetch whose seq changed between request and response is stale and must not be applied.
 * - issueSeq(id) / isInFlight(id): the same per work item, for the per-item live fetches.
 * - anyInFlight() / msSinceLastEdit(): a full refetch waits until the user's edits have settled.
 *
 * Changes the live applier itself applies run inside remote(), so they do not count as local edits.
 * Plain module state: one board is on screen at a time, and nothing here is rendered.
 */

/** A full refetch waits this long after the user's last local edit (a burst of moves settles first). */
export const LOCAL_QUIET_MS = 1500;

/** Live updates do not wait for a request longer than this: it may never answer. */
export const REQUEST_LIMIT_MS = 60_000;

/** The answer of the request, or an error after REQUEST_LIMIT_MS. An answer that comes later is ignored. */
export const withLimit = async <T>(request: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("The request got no answer")), REQUEST_LIMIT_MS);
  });
  try {
    return await Promise.race([request, limit]);
  } finally {
    clearTimeout(timer);
  }
};

let seq = 0;
let lastEditAt = 0;
let remoteDepth = 0;
const issueSeqs = new Map<string, number>();
/** when each edit in flight started; one that is older than REQUEST_LIMIT_MS does not count any more */
const inFlight = new Map<string, Set<{ startedAt: number }>>();
const lateListeners = new Set<() => void>();

const isLate = ({ startedAt }: { startedAt: number }) => Date.now() - startedAt >= REQUEST_LIMIT_MS;

const touch = (issueId?: string) => {
  if (remoteDepth > 0) return;
  seq++;
  lastEditAt = Date.now();
  if (issueId) issueSeqs.set(issueId, seq);
};

export const localEdits = {
  /** A local list change (optimistic move, revert, create, delete). Ignored inside remote(). */
  touch,

  /** Starts an edit that waits for the server. Call the returned function once the request has settled. */
  begin(issueId: string): () => void {
    touch(issueId);
    const edit = { startedAt: Date.now() };
    const edits = inFlight.get(issueId) ?? new Set();
    inFlight.set(issueId, edits.add(edit));
    return () => {
      if (!edits.delete(edit)) return;
      if (edits.size === 0) inFlight.delete(issueId);
      // the server state changed when the request settled: reads started before now are stale
      touch(issueId);
      if (isLate(edit)) lateListeners.forEach((listener) => listener());
    };
  },

  /**
   * Counts the work items as being edited while `request` runs, for the changes that go straight to a service.
   * The result and the error of the request pass through unchanged.
   */
  async during<T>(issueIds: string | string[], request: Promise<T>): Promise<T> {
    const ends = [issueIds].flat().map((issueId) => localEdits.begin(issueId));
    try {
      return await request;
    } finally {
      ends.forEach((end) => end());
    }
  },

  seq: () => seq,
  issueSeq: (issueId: string) => issueSeqs.get(issueId) ?? 0,
  isInFlight: (issueId: string) => [...(inFlight.get(issueId) ?? [])].some((edit) => !isLate(edit)),
  anyInFlight: () => [...inFlight.values()].some((edits) => [...edits].some((edit) => !isLate(edit))),
  msSinceLastEdit: () => Date.now() - lastEditAt,

  /**
   * Calls the listener when a request settles after REQUEST_LIMIT_MS. What its caller then writes to the stores (the
   * answer, or the state before a failed edit) may be older than what they hold. Returns the unsubscribe function.
   */
  onLate(listener: () => void): () => void {
    lateListeners.add(listener);
    return () => lateListeners.delete(listener);
  },

  /** Runs changes that come from the server (the live applier), so they are not counted as local edits. */
  remote<T>(fn: () => T): T {
    remoteDepth++;
    try {
      return fn();
    } finally {
      remoteDepth--;
    }
  },
};
