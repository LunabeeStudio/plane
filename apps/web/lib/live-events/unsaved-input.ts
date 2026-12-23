/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/**
 * What the user has typed and not saved yet, as the readers of server data need to see it.
 *
 * An open editor holds its field from the first keystroke until its text is saved. While live updates are in use,
 * a server answer does not write a held field to the store: the editors take a new store value as their new
 * content, so the text being typed would be replaced, or the server's text would be saved in its place. The
 * other fields of the answer are applied as usual, and the work item is read again once the field is released.
 */

import { isLiveInUse } from "./issue-sync-queue";

type TField = "name" | "description_html" | "comment_html";

/** held fields per work item or comment id */
const held = new Map<string, Set<TField>>();
/** ids with a server change that was not applied because of a held field */
const skipped = new Set<string>();
const listeners = new Set<(id: string) => void>();

export const unsavedInput = {
  hold(id: string, field: TField) {
    const fields = held.get(id) ?? new Set<TField>();
    fields.add(field);
    held.set(id, fields);
  },

  release(id: string, field: TField) {
    const fields = held.get(id);
    if (!fields?.delete(field) || fields.size > 0) return;
    held.delete(id);
    if (skipped.delete(id)) listeners.forEach((listener) => listener(id));
  },

  isHeld: (id: string, field: TField): boolean => !!held.get(id)?.has(field),

  /** `incoming` (a server answer) without the fields the user is typing in. */
  protect<T extends object>(id: string, current: T | undefined, incoming: T): T {
    const fields = held.get(id);
    if (!fields || !isLiveInUse()) return incoming;
    const out = { ...incoming } as Record<string, unknown>;
    for (const field of fields) {
      if (!(field in out)) continue;
      if (out[field] !== (current as Record<string, unknown> | undefined)?.[field]) skipped.add(id);
      delete out[field];
    }
    return out as T;
  },

  /** Whether an entry the server no longer returns has to stay because the user is editing it. */
  keepsRemoved(id: string): boolean {
    if (!held.has(id)) return false;
    skipped.add(id);
    return true;
  },

  /** Called with the id when the last field is released, if a server change was skipped meanwhile. */
  onReleased(listener: (id: string) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
