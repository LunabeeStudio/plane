/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as live from "@/lib/live-events/client";

/** longer than any resync delay (coalesce + jitter, or the minimum interval), shorter than the watchdog */
const SETTLED_MS = 20_000;

class FakeWebSocket extends EventTarget {
  static all: FakeWebSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closedWith: number | undefined;

  constructor() {
    super();
    FakeWebSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code: number) {
    this.readyState = 3;
    this.closedWith = code;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  receive(frame: unknown) {
    this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
  }
  grant(...project_ids: string[]) {
    this.receive({ type: "subscribed", project_ids, denied: [] });
  }
  change(project_id: string, count = 1) {
    const items = Array.from({ length: count }, (_, i) => ({ issue_id: `i${i}`, kinds: [], verbs: [], actor_ids: [] }));
    this.receive({ type: "events", project_id, items });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}

const sockets = FakeWebSocket.all;
const lastSocket = () => sockets[sockets.length - 1];
let page: EventTarget & { visibilityState: string };
let browser: EventTarget;
let network: { onLine: boolean };

const setVisibility = (state: "visible" | "hidden") => {
  page.visibilityState = state;
  page.dispatchEvent(new Event("visibilitychange"));
};

/** subscribes to the projects and records what the listener receives, as "type:project" */
const start = (...projectIds: string[]) => {
  const client = new live.LiveEventsClient();
  const events: string[] = [];
  const unsubscribe = client.subscribeMany("acme", projectIds, (e) => events.push(`${e.type}:${e.project_id}`));
  return { client, events, unsubscribe };
};

const wait = (ms: number) => vi.advanceTimersByTime(ms);

/** waits for the reconnect and opens the new socket */
const reconnect = () => {
  const before = sockets.length;
  for (let ms = 0; sockets.length === before && ms < live.BACKOFF_MAX_MS; ms += 100) wait(100);
  expect(sockets.length).toBe(before + 1);
  lastSocket().open();
};

beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
  browser = Object.assign(new EventTarget(), { location: { origin: "http://plane.test", protocol: "http:" } });
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  network = { onLine: true };
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", network);
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("resync on grant", () => {
  it("regression a: resyncs after a short disconnect", () => {
    const { events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    wait(SETTLED_MS);
    events.length = 0;

    sockets[0].drop();
    reconnect();
    lastSocket().grant("p");
    wait(SETTLED_MS);
    expect(events).toEqual(["resync:p"]);
  });

  it("regression b: resyncs promptly after the first grant", () => {
    const { events } = start("p");
    sockets[0].open();
    wait(3000);
    expect(events).toEqual([]); // open is not enough, the subscription is not active yet
    sockets[0].grant("p");
    wait(1000);
    expect(events).toEqual(["resync:p"]);
    wait(SETTLED_MS);
    expect(events).toHaveLength(1);
  });

  it("regression b: resyncs a project the hub grants later, and only that one", () => {
    const { events } = start("p", "q");
    sockets[0].open();
    sockets[0].grant("q");
    wait(SETTLED_MS);
    events.length = 0;
    sockets[0].grant("p");
    wait(1000);
    expect(events).toEqual(["resync:p"]);
  });

  it("does not resync denied, unknown or transiently refused projects", () => {
    const { events } = start("p", "q");
    sockets[0].open();
    sockets[0].receive({ type: "subscribed", project_ids: [], denied: [] });
    sockets[0].receive({ type: "subscribed", project_ids: ["other"], denied: ["p"] });
    sockets[0].receive({ type: "resync" });
    wait(SETTLED_MS);
    expect(events).toEqual([]);
  });

  it("emits the resyncs of one frame together", () => {
    const ids = Array.from({ length: 50 }, (_, i) => `p${i}`);
    const { events } = start(...ids);
    sockets[0].open();
    expect(sockets[0].sent).toEqual([{ type: "subscribe", workspace_slug: "acme", project_ids: ids }]);
    sockets[0].grant(...ids);
    wait(live.RESYNC_COALESCE_MS - 1);
    expect(events).toHaveLength(0);
    wait(1);
    expect(events).toHaveLength(50);
  });

  it.each([0, 0.5, 1])("spreads the resync after a server drop (random %d)", (random) => {
    const { events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    wait(SETTLED_MS);
    events.length = 0;
    sockets[0].drop();
    reconnect();
    vi.spyOn(Math, "random").mockReturnValue(random);
    lastSocket().grant("p");
    wait(live.RESYNC_COALESCE_MS + random * live.RESYNC_JITTER_MS - 1);
    expect(events).toEqual([]);
    wait(1);
    expect(events).toEqual(["resync:p"]);
  });

  it("does not delay a project opened after a reconnect", () => {
    const { client } = start("p");
    sockets[0].open();
    sockets[0].drop();
    reconnect();
    lastSocket().grant("p");
    const opened = vi.fn();
    client.subscribe("acme", "q", opened);
    lastSocket().grant("q");
    wait(live.RESYNC_COALESCE_MS);
    expect(opened).toHaveBeenCalledTimes(1);
  });
});

describe("hub resync frames", () => {
  it("merges a hub resync with the pending grant resync", () => {
    const { events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    wait(100);
    sockets[0].receive({ type: "resync" });
    wait(SETTLED_MS);
    expect(events).toEqual(["resync:p"]);
  });

  it("postpones, and does not drop, a hub resync that follows an emitted resync", () => {
    const { events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    wait(live.RESYNC_COALESCE_MS);
    expect(events).toHaveLength(1);
    sockets[0].receive({ type: "resync" });
    wait(live.RESYNC_MIN_INTERVAL_MS - 1);
    expect(events).toHaveLength(1);
    wait(1);
    expect(events).toHaveLength(2);
  });

  it("bounds the resyncs of a flapping connection, and still resyncs at the end", () => {
    const { events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    const startedAt = Date.now();
    while (Date.now() - startedAt < 120_000) {
      wait(700);
      lastSocket().drop();
      reconnect();
      lastSocket().grant("p");
    }
    const emitted = events.length;
    expect(emitted).toBeGreaterThan(2);
    expect(emitted).toBeLessThanOrEqual(1 + (Date.now() - startedAt) / live.RESYNC_MIN_INTERVAL_MS);
    wait(SETTLED_MS);
    expect(events).toHaveLength(emitted + 1);
  });
});

describe("unsubscribe and revoke", () => {
  it("cancels the pending resync and every timer", () => {
    const { events, unsubscribe } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
    wait(SETTLED_MS);
    expect(events).toEqual([]);
    expect(sockets[0].closedWith).toBe(1000);
  });

  it("keeps the resync of the projects that stay subscribed", () => {
    const { client, unsubscribe } = start("p");
    const other = vi.fn();
    client.subscribe("acme", "q", other);
    sockets[0].open();
    sockets[0].grant("p", "q");
    unsubscribe();
    expect(sockets[0].sent).toContainEqual({ type: "unsubscribe", project_ids: ["p"] });
    wait(SETTLED_MS);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("reports a revoked project, drops its resync, and asks again only on the next socket", () => {
    const { events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    sockets[0].receive({ type: "revoked", project_ids: ["p"] });
    wait(SETTLED_MS);
    expect(events).toEqual(["revoked:p"]);
    sockets[0].drop();
    reconnect();
    expect(lastSocket().sent).toEqual([{ type: "subscribe", workspace_slug: "acme", project_ids: ["p"] }]);
  });

  it("ignores a late denial of a project that was unsubscribed meanwhile", () => {
    const { client } = start("q");
    const unsubscribe = client.subscribe("acme", "p", () => {});
    sockets[0].open();
    unsubscribe();
    sockets[0].receive({ type: "subscribed", project_ids: [], denied: ["p"] });
    sockets[0].sent.length = 0;
    client.subscribe("acme", "p", () => {});
    expect(sockets[0].sent).toEqual([{ type: "subscribe", workspace_slug: "acme", project_ids: ["p"] }]);
  });
});

describe("hidden tab", () => {
  it("keeps the resync of a grant until the tab is visible", () => {
    const { events } = start("p");
    page.visibilityState = "hidden";
    sockets[0].open();
    sockets[0].grant("p");
    wait(SETTLED_MS);
    expect(events).toEqual([]);
    setVisibility("visible");
    expect(events).toEqual(["resync:p"]);
  });

  it("keeps a resync that was pending when the tab was hidden", () => {
    const { events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    setVisibility("hidden");
    wait(SETTLED_MS);
    expect(events).toEqual([]);
    setVisibility("visible");
    expect(events).toEqual(["resync:p"]);
  });

  it("replays a few buffered events, and resyncs instead when there are too many", () => {
    const { events } = start("p", "q");
    sockets[0].open();
    sockets[0].grant("p", "q");
    wait(SETTLED_MS);
    events.length = 0;

    setVisibility("hidden");
    sockets[0].change("p");
    setVisibility("visible");
    expect(events).toEqual(["events:p"]);

    events.length = 0;
    setVisibility("hidden");
    sockets[0].change("p", live.HIDDEN_BUFFER_CAP + 1);
    sockets[0].change("p");
    sockets[0].change("q");
    setVisibility("visible");
    expect(events).toEqual(["events:q", "resync:p"]);
  });

  it("closes the socket of a tab hidden for long, and resyncs without jitter when it returns", () => {
    const { client, events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    wait(SETTLED_MS);
    events.length = 0;
    setVisibility("hidden");
    const pings = setInterval(() => sockets[0].receive({ type: "ping" }), 25_000);
    wait(live.HIDDEN_CLOSE_MS);
    clearInterval(pings);
    expect(sockets[0].closedWith).toBe(1000);
    wait(live.HIDDEN_CLOSE_MS);
    expect(sockets).toHaveLength(1);
    expect(client.getConnectionStatus()).toEqual({ state: "reconnecting" });

    setVisibility("visible");
    lastSocket().open();
    lastSocket().grant("p");
    wait(live.RESYNC_COALESCE_MS);
    expect(events).toEqual(["resync:p"]);
  });
});

describe("connection", () => {
  it.each([
    [4400, "stop"],
    [4401, "pause"],
    [4403, "stop"],
    [4404, "stop"],
    [4413, "stop"],
    [4429, "retry-max"],
    [1013, "retry-max"],
    [1001, "retry"],
    [1006, "retry"],
    [4408, "retry"],
  ])("close code %i: %s", (code, decision) => {
    expect(live.decideOnClose(code)).toBe(decision);
  });

  it("keeps the backoff within its bounds", () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const step = Math.min(live.BACKOFF_MAX_MS, live.BACKOFF_MIN_MS * 2 ** attempt);
      expect(live.getBackoffDelay(attempt, 0)).toBe(step / 2);
      expect(live.getBackoffDelay(attempt, 1)).toBe(step);
    }
    expect(live.getBackoffDelay(Infinity, 1)).toBe(live.BACKOFF_MAX_MS);
  });

  it("backs off further when the hub accepts and then closes, and starts again once served", () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    start("p");
    const delays: number[] = [];
    const cycle = () => {
      const before = Date.now();
      lastSocket().drop();
      reconnect();
      delays.push(Date.now() - before);
    };
    sockets[0].open();
    for (let i = 0; i < 3; i++) cycle();
    lastSocket().grant("p");
    cycle();
    expect(delays).toEqual([1000, 2000, 4000, 1000]);
  });

  it.each(["connecting", "open"])("the watchdog replaces a silent %s socket", (phase) => {
    start("p");
    if (phase === "open") sockets[0].open();
    wait(live.WATCHDOG_MS - 1);
    expect(sockets[0].closedWith).toBeUndefined();
    wait(1);
    expect(sockets[0].closedWith).toBe(4000);
    reconnect();
  });

  it("answers pings, which keep the connection alive", () => {
    start("p");
    sockets[0].open();
    for (let i = 0; i < 10; i++) {
      wait(25_000);
      sockets[0].receive({ type: "ping" });
    }
    expect(sockets).toHaveLength(1);
    expect(sockets[0].sent.filter((frame) => frame.type === "pong")).toHaveLength(10);
  });

  it("4401 pauses until the user is active, then resyncs", () => {
    const { client, events } = start("p");
    sockets[0].open();
    sockets[0].drop(4401);
    expect(client.getConnectionStatus()).toEqual({ state: "offline", offlineReason: "unauthenticated" });
    wait(10 * live.BACKOFF_MAX_MS);
    expect(sockets).toHaveLength(1);

    browser.dispatchEvent(new Event("focus"));
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].grant("p");
    expect(client.getConnectionStatus()).toEqual({ state: "connected" });
    wait(SETTLED_MS);
    expect(events).toEqual(["resync:p"]);
  });

  it("4404 stays idle and never reconnects", () => {
    const { client } = start("p");
    sockets[0].open();
    sockets[0].drop(4404);
    expect(client.getConnectionStatus()).toEqual({ state: "idle" });
    wait(10 * live.BACKOFF_MAX_MS);
    browser.dispatchEvent(new Event("focus"));
    client.subscribe("acme", "q", () => {});
    expect(sockets).toHaveLength(1);
    expect(client.getConnectionStatus()).toEqual({ state: "idle" });
  });

  it("goes offline with the network and reconnects with it", () => {
    const { client, events } = start("p");
    sockets[0].open();
    sockets[0].grant("p");
    network.onLine = false;
    browser.dispatchEvent(new Event("offline"));
    expect(client.getConnectionStatus()).toEqual({ state: "offline", offlineReason: "network" });
    wait(SETTLED_MS);
    expect(events).toEqual([]);
    network.onLine = true;
    browser.dispatchEvent(new Event("online"));
    lastSocket().open();
    lastSocket().grant("p");
    wait(1000);
    expect(events).toEqual(["resync:p"]);
  });
});
