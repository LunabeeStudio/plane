/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { logger } from "@plane/logger";

type Stoppable = { stop: () => Promise<void> };

/** The running hub, registered by the events controller so the server can stop it on shutdown. */
let runningHub: Stoppable | null = null;
export const registerEventsHub = (hub: Stoppable | null): void => {
  runningHub = hub;
};

/** Close the events sockets and the Redis subscriber. Never rejects: a hub failure must not cut the document drain short. */
export const stopEventsHub = async (): Promise<void> => {
  try {
    await runningHub?.stop();
  } catch (error) {
    logger.error("LIVE_EVENTS: hub failed to stop", error instanceof Error ? error.message : "unknown");
  }
};
