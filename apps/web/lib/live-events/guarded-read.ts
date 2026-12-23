/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/**
 * Guards for store reads that can run at any time once live updates are in use, so also while the user changes
 * the same data. They do nothing when live updates are not in use.
 */

import { toJS } from "mobx";
import { cloneDeep, isEqual } from "lodash-es";
import { isLiveInUse } from "./issue-sync-queue";
import { localEdits } from "./local-edits";

/** Call it when a read starts. `isStale(id)` then tells whether the user has edited that entry since. */
export const startRead = () => {
  const startedAt = localEdits.seq();
  const isStale = (id: string) => isLiveInUse() && (localEdits.isInFlight(id) || localEdits.issueSeq(id) > startedAt);
  return { isStale, fresh: <T extends { id: string }>(items: T[]) => items.filter((item) => !isStale(item.id)) };
};

const MAX_READS = 3;

/** Reads again when `current` (what the answer will replace) changed meanwhile: the answer may miss that change. */
export const readSettled = async <T>(read: () => Promise<T>, current: () => unknown): Promise<T> => {
  for (let count = 1; ; count++) {
    const before = cloneDeep(toJS(current()));
    // oxlint-disable-next-line no-await-in-loop
    const result = await read();
    if (count === MAX_READS || !isLiveInUse() || isEqual(before, toJS(current()))) return result;
  }
};
