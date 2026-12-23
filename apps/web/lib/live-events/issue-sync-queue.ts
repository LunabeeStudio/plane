/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/**
 * one PATCH at a time per work item.
 *
 * Two quick edits of the same work item (a card dragged A->B->C) used to send two concurrent PATCHes, which
 * the API can process in either order, so the earlier edit could win. Here a work item has at most one
 * request in flight. Edits made meanwhile are merged into one pending payload (later fields win), sent when
 * the request in flight settles: A->B->C sends B and then C, or only C when B has not started.
 *
 * The board is still updated at once (optimistically) by the caller; only the server writes are serialized.
 *
 * On a failed request the fields it carried go back to their last confirmed server state. The rollback runs
 * once, here, not in every caller: a caller's own "before" may be an optimistic state that never reached the
 * server. A later edit of one of these fields that was still waiting is rolled back with them, and its caller
 * gets the error as well; the other waiting fields are sent as usual.
 *
 * The queue is used only while live updates are in use (see shouldQueue). Without them every edit sends its own
 * PATCH at once and reverts itself, as it did before live updates existed.
 */

import { omit } from "lodash-es";
import type { TIssue } from "@plane/types";
import { getLiveEventsClient } from "./client";
import { withLimit } from "./local-edits";

type TWaiter = {
  keys: string[];
  resolve: () => void;
  reject: (error: unknown) => void;
  /** a part of the edit was rolled back, the rest is still to be sent */
  failure?: { error: unknown };
};

type TPending = { data: Partial<TIssue>; waiters: TWaiter[] };

type TEntry = {
  /** the last state the server confirmed (or held before the first edit of this run) */
  confirmed: Partial<TIssue>;
  /** fields not yet sent, merged; more than one payload only where skip_activity differs */
  pending: TPending[];
  running: boolean;
  send: (payload: Partial<TIssue>) => Promise<unknown>;
  rollback: (revert: Partial<TIssue>) => void;
};

const entries = new Map<string, TEntry>();
/** work items with requests sent outside the queue, and how many */
const direct = new Map<string, number>();

/**
 * Live updates work in this tab: the socket is open, or was open and is being re-established. While the first
 * connection is being opened it is not known yet whether the deployment has live updates, so that is a "no",
 * like nothing subscribed, live updates disabled, and offline.
 */
export const isLiveInUse = () => {
  const { state } = getLiveEventsClient().getConnectionStatus();
  return state === "connected" || state === "reconnecting";
};

const pickFields = (source: Partial<TIssue>, keys: string[]): Partial<TIssue> => {
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = (source as Record<string, unknown>)[key];
  return out as Partial<TIssue>;
};

/**
 * Not a field: with it the API records and announces nothing for the payload (a description changed by a migration).
 * A payload with it is therefore never merged with one without it.
 */
const SKIP_ACTIVITY = "skip_activity";
const skipOf = (data: Partial<TIssue>) => (data as Record<string, unknown>)[SKIP_ACTIVITY];
const fieldsOf = (data: Partial<TIssue>) => Object.keys(data).filter((key) => key !== SKIP_ACTIVITY);

/** What is left to send without the fields of a failed request. Edits with nothing left to send get the error. */
const withoutFields = (pending: TPending, failed: string[], error: unknown): TPending[] => {
  const left = fieldsOf(pending.data).filter((key) => !failed.includes(key));
  const waiters = pending.waiters.filter((waiter) => {
    if (waiter.keys.some((key) => failed.includes(key))) waiter.failure = { error };
    if (!waiter.failure || waiter.keys.some((key) => left.includes(key))) return true;
    waiter.reject(error);
    return false;
  });
  const dropped = fieldsOf(pending.data).filter((key) => !left.includes(key));
  if (left.length > 0) return [{ data: omit(pending.data, dropped) as Partial<TIssue>, waiters }];
  waiters.forEach((waiter) => waiter.resolve());
  return [];
};

const pump = async (issueId: string, entry: TEntry) => {
  entry.running = true;
  for (let batch = entry.pending.shift(); batch; batch = entry.pending.shift()) {
    const fields = fieldsOf(batch.data);
    try {
      // sends whatever the latest caller provided, so the request uses the current route and service.
      // One request at a time is the point of this queue, so the await stays in the loop. A request without an
      // answer counts as failed after a while; if the server did take it, its live event brings the change back.
      // oxlint-disable-next-line no-await-in-loop
      await withLimit(entry.send(batch.data));
      entry.confirmed = { ...entry.confirmed, ...pickFields(batch.data, fields) };
      batch.waiters.forEach((waiter) => (waiter.failure ? waiter.reject(waiter.failure.error) : waiter.resolve()));
    } catch (error) {
      let reverted = fields;
      if (skipOf(batch.data)) {
        // not the user's edit: the edits waiting behind it are still sent, and stay on screen
        const waiting = new Set(entry.pending.flatMap(({ data }) => fieldsOf(data)));
        reverted = fields.filter((key) => !waiting.has(key));
      } else entry.pending = entry.pending.flatMap((pending) => withoutFields(pending, fields, error));
      try {
        if (reverted.length > 0) entry.rollback(pickFields(entry.confirmed, reverted));
      } catch (rollbackError) {
        console.error("work item rollback failed", rollbackError);
      }
      batch.waiters.forEach((waiter) => waiter.reject(error));
    }
  }
  entry.running = false;
  entries.delete(issueId);
};

export const issueSyncQueue = {
  /**
   * Whether an edit that starts now goes through the queue. A work item never has requests on both paths: while
   * one path still has a request for it, the next edits follow, even when the connection state changed meanwhile.
   */
  shouldQueue: (issueId: string): boolean => entries.has(issueId) || (!direct.has(issueId) && isLiveInUse()),

  /** Sends a request at once, outside the queue. The caller handles the failure. */
  async sendDirect<T>(issueId: string, send: () => Promise<T>): Promise<T> {
    direct.set(issueId, (direct.get(issueId) ?? 0) + 1);
    try {
      return await send();
    } finally {
      const left = (direct.get(issueId) ?? 1) - 1;
      if (left > 0) direct.set(issueId, left);
      else direct.delete(issueId);
    }
  },

  /**
   * Queues `data` for the work item and resolves when the request that carries it has settled.
   * `confirmedBase` is the work item before this edit; it is used only when no request is queued yet.
   */
  enqueue(params: {
    issueId: string;
    data: Partial<TIssue>;
    confirmedBase: Partial<TIssue> | undefined;
    send: (payload: Partial<TIssue>) => Promise<unknown>;
    rollback: (revert: Partial<TIssue>) => void;
  }): Promise<void> {
    const { issueId, data, confirmedBase, send, rollback } = params;
    let entry = entries.get(issueId);
    if (!entry) {
      entry = { confirmed: { ...confirmedBase }, pending: [], running: false, send, rollback };
      entries.set(issueId, entry);
    }
    // the latest caller's store sends and rolls back
    entry.send = send;
    entry.rollback = rollback;
    let pending = entry.pending.at(-1);
    if (!pending || skipOf(pending.data) !== skipOf(data)) entry.pending.push((pending = { data: {}, waiters: [] }));
    pending.data = { ...pending.data, ...data };
    const { waiters } = pending;
    const done = new Promise<void>((resolve, reject) => waiters.push({ keys: fieldsOf(data), resolve, reject }));
    if (!entry.running) void pump(issueId, entry);
    return done;
  },

  /** True while a request for the work item is in flight or waiting. */
  isBusy: (issueId: string) => entries.has(issueId),
};
