/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { EventEmitter } from "events";
import { vi } from "vitest";
import type { EventsAuthApi } from "@/events/auth";
import type { EventsConfig } from "@/events/config";
import { parseEventsConfig } from "@/events/config";
import type { SocketLike } from "@/events/hub";
import { EventsHub } from "@/events/hub";

export const ORIGIN = "https://plane.example.com";
export const PROJECT_A = "11111111-1111-4111-8111-111111111111";
export const PROJECT_B = "22222222-2222-4222-8222-222222222222";
export const MEMBER = 15;
export const GUEST = 5;

export const issueId = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;

type Frame = Record<string, unknown> & { type: string };

export class FakeSocket extends EventEmitter implements SocketLike {
  readyState = 1;
  bufferedAmount = 0;
  frames: Frame[] = [];
  closeCode: number | undefined;
  /** false plays a peer that never answers the close handshake */
  answersClose = true;
  terminated = false;

  send(data: string) {
    this.frames.push(JSON.parse(data));
  }
  ping() {
    this.emit("pong");
  }
  close(code?: number) {
    this.closeCode ??= code;
    this.readyState = 2;
    if (this.answersClose) this.end();
  }
  terminate() {
    this.terminated = true;
    this.end();
  }
  private end() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }

  say(message: unknown) {
    this.emit("message", Buffer.from(typeof message === "string" ? message : JSON.stringify(message)));
  }
  subscribe(...projectIds: string[]) {
    this.say({ type: "subscribe", workspace_slug: "acme", project_ids: projectIds });
  }
  ofType(type: string) {
    return this.frames.filter((frame) => frame.type === type);
  }
}

export class FakeSubscriber extends EventEmitter {
  psubscribe = vi.fn<(...patterns: string[]) => Promise<unknown>>(async () => 1);
  quit = vi.fn<() => Promise<unknown>>(async () => "OK");

  publish(event: Record<string, unknown>, channelProject = event.project_id) {
    this.publishRaw(JSON.stringify({ v: 1, kind: "issue", verb: "updated", ...event }), channelProject);
  }
  publishRaw(raw: string, channelProject: unknown) {
    this.emit("pmessage", "plane:live-events:*", `plane:live-events:${String(channelProject)}`, raw);
  }
}

export const httpError = (statusCode?: number) => Object.assign(new Error("upstream"), { statusCode });

export function createHub(overrides: Partial<EventsConfig> = {}) {
  const subscriber = new FakeSubscriber();
  // the user id is the cookie value: "session-id=alice" is alice
  const auth = {
    currentUser: vi.fn<EventsAuthApi["currentUser"]>(async (cookie) => ({ id: cookie.split("=")[1] })),
    projectRoles: vi.fn<EventsAuthApi["projectRoles"]>(async () => ({ [PROJECT_A]: MEMBER, [PROJECT_B]: MEMBER })),
  };
  const log = { warn: vi.fn<(message: string) => void>() };
  const hub = new EventsHub({
    config: { ...parseEventsConfig({ LIVE_EVENTS_ENABLED: "1", WEB_URL: ORIGIN }), ...overrides },
    auth,
    createSubscriber: () => subscriber,
    log,
    random: () => 0.5,
  });
  const connect = (headers: Record<string, string | undefined> = {}, ws = new FakeSocket()) => {
    hub.handleConnection(ws, { headers: { origin: ORIGIN, cookie: "session-id=alice", ...headers } });
    return ws;
  };
  return { hub, subscriber, auth, log, connect };
}

/** Let the pending promises settle without firing a hub timer. */
export const settle = () => vi.advanceTimersByTimeAsync(0);
