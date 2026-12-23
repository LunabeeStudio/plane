/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { HubStats } from "./hub";

/** The running hub, registered by the events controller so the health controller can read its counters. */
let statsSource: (() => HubStats) | null = null;
export const registerStatsSource = (source: (() => HubStats) | null): void => {
  statsSource = source;
};

export type LiveStats = {
  startedAt: string;
  uptimeSeconds: number;
  eventsEnabled: boolean;
  events: HubStats | null;
};

export const collectStats = (now: number = Date.now()): LiveStats => {
  const uptimeSeconds = Math.floor(process.uptime());
  return {
    startedAt: new Date(now - uptimeSeconds * 1000).toISOString(),
    uptimeSeconds,
    eventsEnabled: statsSource !== null,
    events: statsSource ? statsSource() : null,
  };
};
