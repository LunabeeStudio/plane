/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** a read that failed is tried again after this, and twice as long each further time, up to the maximum */
export const RETRY_MS = 1500;
const RETRY_MAX_MS = 60_000;
/** then it is given up until something else asks for it */
export const MAX_RETRIES = 8;

/** Tries failed reads again, less and less often. Each read has a `key`, under which its failures are counted. */
export class FailedReads {
  private failures = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  failed(key: string, readAgain: () => void) {
    const count = this.failures.get(key) ?? 0;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (count === MAX_RETRIES) {
      this.failures.delete(key);
      return;
    }
    this.failures.set(key, count + 1);
    // spread out, because a failing server fails for every client at once
    const delay = Math.min(RETRY_MS * 2 ** count, RETRY_MAX_MS) * (1 + Math.random() / 2);
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        readAgain();
      }, delay)
    );
  }

  /** A retry that waits already still runs: it may be for more than what was read now. */
  succeeded(key: string) {
    this.failures.delete(key);
  }

  dispose() {
    this.timers.forEach((timer) => clearTimeout(timer));
    this.timers.clear();
  }
}
