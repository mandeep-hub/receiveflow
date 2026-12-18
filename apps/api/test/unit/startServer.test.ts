// API startup and shutdown: the port setting, startup messages and graceful
// shutdown. No database: a bare Express app, or the real server.ts given an
// unusable database address.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import path from "node:path";
import express from "express";
import { installGracefulShutdown, parsePort, startServer } from "../../src/startServer.ts";

// Starts the server and waits until it has either started or called exit.
async function start(t: TestContext, port: number) {
  const logged = t.mock.method(console, "log", () => {});
  const errored = t.mock.method(console, "error", () => {});
  const exits: number[] = [];

  const server: Server = await new Promise((resolve) => {
    const started = startServer(express(), port, (code) => {
      exits.push(code);
      resolve(started);
    });
    started.once("listening", () => resolve(started));
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  return {
    exits,
    logs: () => logged.mock.calls.map((call) => String(call.arguments[0])),
    errors: () => errored.mock.calls.map((call) => String(call.arguments[0])),
  };
}

// A port that something else is already listening on, on every address.
async function occupiedPort(t: TestContext) {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, resolve));
  t.after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));

  return (blocker.address() as AddressInfo).port;
}

test("a successful start reports that the API is running and does not exit", async (t) => {
  // Port 0 picks a free port; the message shows the port that was asked for.
  const { exits, logs, errors } = await start(t, 0);

  // Express calls the callback from the same "listening" event.
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(logs(), ["ReceiveFlow API running on http://localhost:0"]);
  assert.deepEqual(errors(), []);
  assert.deepEqual(exits, []);
});

test("a port already in use is reported, exits with 1 and never says the API is running", async (t) => {
  const port = await occupiedPort(t);
  const { exits, logs, errors } = await start(t, port);

  assert.deepEqual(errors(), [`ReceiveFlow API failed to start: port ${port} is already in use`]);
  assert.deepEqual(exits, [1]);
  assert.deepEqual(logs(), []);
});

test("PORT not provided or empty: defaults to 3000", () => {
  assert.equal(parsePort(undefined), 3000);
  assert.equal(parsePort(""), 3000);
  assert.equal(parsePort("  "), 3000);
});

test("a valid PORT is used", () => {
  assert.equal(parsePort("8080"), 8080);
  assert.equal(parsePort(" 8080 "), 8080);
  assert.equal(parsePort("1"), 1);
  assert.equal(parsePort("65535"), 65535);
});

test("PORT=0, non-numbers and values above 65535 are rejected", () => {
  for (const value of ["0", "00000", "invalid", "65536", "99999", "100000", "-1", "+80", "80.5", "1e3", "0x50", "80 81", "8080abc"]) {
    assert.throws(() => parsePort(value), /^Error: PORT must be a whole number from 1 to 65535$/, value);
  }
});

// --- Graceful shutdown ---------------------------------------------------------

// A shutdown that hangs fails the test instead of waiting for the 8 s default.
const SHUTDOWN_TEST_TIMEOUT = { timeout: 5_000 };

// An app with /health and a /slow route that answers only once released.
function appWithSlowRoute() {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));

  const app = express();
  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.get("/slow", async (_req, res) => {
    markStarted();
    await released;
    res.json({ done: true });
  });

  return { app, started, release };
}

// Starts the app with graceful shutdown installed. Signals come from a stand-in
// emitter, so the test process itself never receives them.
async function startWithShutdown(t: TestContext, app: express.Express, timeoutMs?: number) {
  const logged = t.mock.method(console, "log", () => {});
  const errored = t.mock.method(console, "error", () => {});

  const server: Server = await new Promise((resolve) => {
    const started = startServer(app, 0, () => {});
    started.once("listening", () => resolve(started));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const signals = new EventEmitter();
  const exits: number[] = [];
  let exited!: (code: number) => void;
  const firstExit = new Promise<number>((resolve) => (exited = resolve));
  const onClosed = t.mock.fn(async () => {});

  installGracefulShutdown(server, {
    onClosed,
    timeoutMs,
    signals,
    exit: (code) => {
      exits.push(code);
      exited(code);
    },
  });

  const { port } = server.address() as AddressInfo;

  return {
    signals,
    exits,
    firstExit,
    onClosed,
    url: (pathname: string) => `http://127.0.0.1:${port}${pathname}`,
    logs: () => logged.mock.calls.map((call) => String(call.arguments[0])),
    errors: () => errored.mock.calls.map((call) => String(call.arguments[0])),
  };
}

test("SIGTERM closes the server, disconnects the database and exits with 0", SHUTDOWN_TEST_TIMEOUT, async (t) => {
  const { app } = appWithSlowRoute();
  const { signals, exits, firstExit, onClosed, url, logs, errors } = await startWithShutdown(t, app);

  // Leaves an idle keep-alive connection open, which must not hold up shutdown.
  assert.equal((await fetch(url("/health"))).status, 200);

  signals.emit("SIGTERM", "SIGTERM");

  assert.equal(await firstExit, 0);
  assert.equal(onClosed.mock.callCount(), 1);
  await assert.rejects(fetch(url("/health")));
  assert.deepEqual(logs().slice(-2), [
    "ReceiveFlow API shutting down (SIGTERM); waiting for active requests to finish",
    "ReceiveFlow API stopped",
  ]);
  assert.deepEqual(errors(), []);

  // Handlers are removed after the first signal: another one is not handled
  // again (for the real process, a second Ctrl+C stops it immediately).
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.equal(signals.listenerCount("SIGINT"), 0);
  assert.deepEqual(exits, [0]);
});

test("SIGINT lets an active request finish and refuses new connections meanwhile", SHUTDOWN_TEST_TIMEOUT, async (t) => {
  const { app, started, release } = appWithSlowRoute();
  const { signals, exits, firstExit, onClosed, url, logs } = await startWithShutdown(t, app);

  const slow = fetch(url("/slow"));
  await started;

  signals.emit("SIGINT", "SIGINT");

  // While the request is still running: no new connections, no exit yet, and
  // the database is still connected.
  await assert.rejects(fetch(url("/health")));
  assert.deepEqual(exits, []);
  assert.equal(onClosed.mock.callCount(), 0);

  release();
  const response = await slow;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { done: true });

  // The finished request's keep-alive connection is closed promptly, well
  // before the 8 s timeout (the test itself times out after 5 s).
  assert.equal(await firstExit, 0);
  assert.equal(onClosed.mock.callCount(), 1);
  assert.match(logs().join("\n"), /shutting down \(SIGINT\)/);
});

test("requests still running after the timeout are cut off and the API exits with 1", SHUTDOWN_TEST_TIMEOUT, async (t) => {
  const { app, started, release } = appWithSlowRoute();
  t.after(release);
  const { signals, exits, firstExit, onClosed, url, errors } = await startWithShutdown(t, app, 200);

  const slow = fetch(url("/slow"));
  await started;

  signals.emit("SIGTERM", "SIGTERM");

  assert.equal(await firstExit, 1);
  await assert.rejects(slow);
  assert.deepEqual(errors(), [
    "ReceiveFlow API shutdown timed out after 200 ms; closing the remaining connections",
  ]);

  // The server finishes closing after the forced exit: it must not exit a
  // second time, and the database step is skipped.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(exits, [1]);
  assert.equal(onClosed.mock.callCount(), 0);
});

test("a database disconnect that never finishes is ended by the timeout with exit code 1", SHUTDOWN_TEST_TIMEOUT, async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  const errored = t.mock.method(console, "error", () => {});
  const server: Server = await new Promise((resolve) => {
    const started = startServer(express(), 0, () => {});
    started.once("listening", () => resolve(started));
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const signals = new EventEmitter();
  const exits: number[] = [];
  const onClosed = t.mock.fn(() => new Promise<void>(() => {}));
  const firstExit = new Promise<number>((resolve) => {
    installGracefulShutdown(server, {
      signals,
      timeoutMs: 200,
      onClosed,
      exit: (code) => {
        exits.push(code);
        resolve(code);
      },
    });
  });

  signals.emit("SIGTERM", "SIGTERM");

  assert.equal(await firstExit, 1);
  // No requests were running, so the server closed and the disconnect started
  // before the timeout fired.
  assert.equal(onClosed.mock.callCount(), 1);

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(exits, [1]);
  assert.deepEqual(
    errored.mock.calls.map((call) => String(call.arguments[0])),
    ["ReceiveFlow API shutdown timed out after 200 ms; closing the remaining connections"],
  );
  assert.doesNotMatch(
    logged.mock.calls.map((call) => String(call.arguments[0])).join("\n"),
    /ReceiveFlow API stopped/,
  );
});

test("a failing database disconnect is reported without details and exits with 1", SHUTDOWN_TEST_TIMEOUT, async (t) => {
  const errored = t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  const server: Server = await new Promise((resolve) => {
    const started = startServer(express(), 0, () => {});
    started.once("listening", () => resolve(started));
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const signals = new EventEmitter();
  const exitCode = new Promise<number>((resolve) => {
    installGracefulShutdown(server, {
      signals,
      exit: resolve,
      onClosed: async () => {
        throw new Error("postgresql://user:secret@db:5432/receiveflow unreachable");
      },
    });
  });

  signals.emit("SIGTERM", "SIGTERM");

  assert.equal(await exitCode, 1);
  const errors = errored.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(errors, ["ReceiveFlow API shutdown: closing the database connection failed"]);
});

// --- The real server.ts, in its own process ----------------------------------

// Has no database to reach: nothing here sends a request that needs one.
// Every setting the API reads is given here: dotenv never overrides a variable
// that is already set, so apps/api/.env can't change how these tests run.
const API_ROOT = path.resolve(import.meta.dirname, "../..");
const SERVER_ENV = {
  PATH: process.env.PATH,
  DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/receiveflow_no_database",
  NODE_ENV: "test",
  FRONTEND_ORIGIN: "http://localhost:5173",
  TRUST_PROXY: "0",
  MAIL_TRANSPORT: "memory",
};

// A server that neither starts nor exits fails the test instead of hanging it.
const SPAWN_TIMEOUT = { timeout: 10_000 };

function runServer(port: string) {
  return spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: API_ROOT,
    env: { ...SERVER_ENV, PORT: port },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Waits for the process to exit, or for its output to contain `until`.
function outcome(server: ChildProcess, until: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    let stdout = "";
    let stderr = "";

    server.stdout!.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes(until)) resolve({ code: null, stdout, stderr });
    });
    server.stderr!.on("data", (chunk) => (stderr += chunk));
    server.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("server.ts listens on the port from PORT", SPAWN_TIMEOUT, async (t) => {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, resolve));
  const { port } = blocker.address() as AddressInfo;
  await new Promise((resolve) => blocker.close(resolve));

  const server = runServer(String(port));
  t.after(() => void server.kill());

  const { stdout } = await outcome(server, "running on");
  assert.match(stdout, new RegExp(`ReceiveFlow API running on http://localhost:${port}`));
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
});

test("server.ts refuses an invalid PORT with a clear error and exit code 1", SPAWN_TIMEOUT, async () => {
  for (const value of ["0", "invalid", "65536"]) {
    const { code, stdout, stderr } = await outcome(runServer(value), "running on");

    assert.equal(code, 1, value);
    assert.match(stderr, /ReceiveFlow API failed to start: PORT must be a whole number from 1 to 65535/, value);
    assert.doesNotMatch(stdout, /running on/, value);
  }
});

// Real signals sent to a real process: Node passes the signal's name to the
// listener, and the log must show it (never "undefined").
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`server.ts shuts down cleanly on a real ${signal}, logs its name and exits with 0`, SPAWN_TIMEOUT, async (t) => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, resolve));
    const { port } = blocker.address() as AddressInfo;
    await new Promise((resolve) => blocker.close(resolve));

    const server = runServer(String(port));
    t.after(() => void server.kill("SIGKILL"));

    let stdout = "";
    server.stdout!.on("data", (chunk) => (stdout += chunk));
    const exited = new Promise<number | null>((resolve) => server.on("close", (code) => resolve(code)));

    await outcome(server, "running on");
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);

    server.kill(signal);

    assert.equal(await exited, 0);
    assert.match(
      stdout,
      new RegExp(`ReceiveFlow API shutting down \\(${signal}\\); waiting for active requests to finish`),
    );
    assert.doesNotMatch(stdout, /shutting down \(undefined\)/);
    assert.match(stdout, /ReceiveFlow API stopped/);
  });
}

test("server.ts still reports a port already in use and exits with 1", SPAWN_TIMEOUT, async (t) => {
  const port = await occupiedPort(t);
  const { code, stdout, stderr } = await outcome(runServer(String(port)), "running on");

  assert.equal(code, 1);
  assert.match(stderr, new RegExp(`ReceiveFlow API failed to start: port ${port} is already in use`));
  assert.doesNotMatch(stdout, /running on/);
});
