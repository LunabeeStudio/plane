/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { Server as HttpServer } from "http";
import { createServer } from "http";
import type { AddressInfo, Socket } from "net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { FakeSubscriber, MEMBER, ORIGIN, PROJECT_A } from "./helpers";

const mocks = vi.hoisted(() => ({
  env: {
    PORT: "0",
    LIVE_BASE_PATH: "/live",
    COMPRESSION_LEVEL: 6,
    COMPRESSION_THRESHOLD: 1024,
    CORS_ALLOWED_ORIGINS: "",
    LIVE_SERVER_SECRET_KEY: "",
    API_BASE_URL: "",
  },
  drain: vi.fn<() => Promise<void>>(),
  duplicate: vi.fn<() => unknown>(),
  redisDisconnect: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/env", () => ({ env: mocks.env }));
vi.mock("@/hocuspocus", () => ({
  HocusPocusServerManager: { getInstance: () => ({ initialize: async () => ({ closeConnections: () => {} }) }) },
}));
vi.mock("@/redis", () => ({
  redisManager: {
    initialize: async () => {},
    getClient: () => ({ duplicate: mocks.duplicate }),
    disconnect: mocks.redisDisconnect,
  },
}));
vi.mock("@/lib/drain-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/drain-server")>()),
  drainCollaborationServer: mocks.drain,
}));

const { Server } = await import("@/server");
const { registerEventsHub } = await import("@/events/shutdown");

const listen = async (server: HttpServer) => {
  if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
  return (server.address() as AddressInfo).port;
};

/** The Plane API: "session-id=alice" is a member of PROJECT_A, anything else is no session. */
const api = createServer((req, res) => {
  const known = req.headers.cookie === "session-id=alice";
  const body = req.url === "/api/users/me/" ? { id: "alice" } : { [PROJECT_A]: MEMBER };
  res.writeHead(known ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(known ? body : {}));
});

let subscriber: FakeSubscriber;
let url: string;
let server: InstanceType<typeof Server>;

async function startServer() {
  server = new Server();
  await server.initialize();
  server.listen();
  url = `ws://127.0.0.1:${await listen((server as unknown as { httpServer: HttpServer }).httpServer)}/live/events`;
}

function connect(cookie = "session-id=alice", origin = ORIGIN) {
  const ws = new WebSocket(url, { headers: { origin, cookie } });
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (data) => frames.push(JSON.parse(String(data))));
  ws.on("error", () => {});
  const closed = new Promise<number>((resolve) => {
    ws.on("close", resolve);
  });
  const opened = new Promise<void>((resolve) => {
    ws.on("open", () => resolve());
  });
  return { ws, frames, closed, opened };
}

async function subscribe() {
  const client = connect();
  await client.opened;
  client.ws.send(JSON.stringify({ type: "subscribe", workspace_slug: "acme", project_ids: [PROJECT_A] }));
  await vi.waitFor(() =>
    expect(client.frames).toContainEqual({ type: "subscribed", project_ids: [PROJECT_A], denied: [] })
  );
  return client;
}

describe("events endpoint of the live server", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("LIVE_EVENTS_ENABLED", "1");
    vi.stubEnv("WEB_URL", ORIGIN);
    mocks.env.API_BASE_URL = `http://127.0.0.1:${await listen(api.listening ? api : api.listen(0, "127.0.0.1"))}`;
    subscriber = new FakeSubscriber();
    mocks.duplicate.mockReturnValue(subscriber);
    mocks.drain.mockResolvedValue();
    mocks.redisDisconnect.mockResolvedValue();
    await startServer();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    registerEventsHub(null);
    await new Promise((resolve) => {
      api.close(resolve);
      api.closeAllConnections();
    });
  });

  it("shuts down with an open events socket, before Redis disconnects", async () => {
    const { closed } = await subscribe();
    const startedAt = Date.now();
    await expect(server.destroy()).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(2000);
    await expect(closed).resolves.toBe(1001);
    expect(subscriber.quit.mock.invocationCallOrder[0]).toBeLessThan(mocks.redisDisconnect.mock.invocationCallOrder[0]);
  });

  it("shuts down when a client never answers the close", async () => {
    const { ws } = await subscribe();
    (ws as unknown as { _socket: Socket })._socket.pause();
    await expect(server.destroy()).resolves.toBeUndefined();
    ws.terminate();
  }, 10_000);

  it("finishes the document drain when the hub fails to stop", async () => {
    registerEventsHub({ stop: () => Promise.reject(new Error("hub broke")) });
    let drained = false;
    mocks.drain.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      drained = true;
    });
    await expect(server.destroy()).resolves.toBeUndefined();
    expect(drained).toBe(true);
    expect(mocks.redisDisconnect).toHaveBeenCalledOnce();
  });

  it("closes 4401 for a refused session and 4403 for a wrong origin", async () => {
    await expect(connect("session-id=mallory").closed).resolves.toBe(4401);
    await expect(connect(undefined, "https://evil.example.com").closed).resolves.toBe(4403);
    await server.destroy();
  });

  it("makes ws refuse an oversized frame", async () => {
    const { ws, closed } = await subscribe();
    ws.send("x".repeat(4097));
    await expect(closed).resolves.toBe(1009);
    await server.destroy();
  });

  it("survives a bad frame from a refused socket", async () => {
    const uncaught = vi.fn<(error: Error) => void>();
    process.on("uncaughtException", uncaught);
    const { ws, closed } = connect(undefined, "https://evil.example.com");
    // raw bytes, written before the client answers the close: an unmasked frame with reserved bits set
    ws.on("open", () => (ws as unknown as { _socket: Socket })._socket.write(Buffer.from([0xff, 0x01, 0x00])));
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    process.off("uncaughtException", uncaught);
    expect(uncaught).not.toHaveBeenCalled();
    await server.destroy();
  });

  it("closes 4404 when live events are disabled", async () => {
    await server.destroy();
    vi.stubEnv("LIVE_EVENTS_ENABLED", "");
    await startServer();
    await expect(connect().closed).resolves.toBe(4404);
    await server.destroy();
  });
});
