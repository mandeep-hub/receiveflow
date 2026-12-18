// Starts the HTTP server. Express 5 passes listen errors to the callback, so
// the callback has to check for one before reporting that the API is running.
// installGracefulShutdown stops it again cleanly on SIGTERM or SIGINT.
import type { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { Express } from "express";

const DEFAULT_PORT = 3000;
const MAX_PORT = 65535;

// Longest wait for active requests on shutdown. Must stay below Docker's
// stop_grace_period for the api service (docker-compose.yml), so the API
// finishes its own shutdown before Docker kills it.
export const SHUTDOWN_TIMEOUT_MS = 8_000;
// How often idle keep-alive connections are closed while shutting down.
// server.close() closes the idle ones only once, so a connection whose request
// finishes later would otherwise keep the server open until the timeout.
const IDLE_CONNECTION_SWEEP_MS = 100;
const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

// The port from the PORT setting, or the local development default when it is
// unset or empty. Anything else that isn't a valid port throws, so the API
// refuses to start instead of listening on the wrong port.
export function parsePort(value: string | undefined) {
  const text = value?.trim();

  if (!text) {
    return DEFAULT_PORT;
  }

  const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;

  if (port < 1 || port > MAX_PORT) {
    throw new Error(`PORT must be a whole number from 1 to ${MAX_PORT}`);
  }

  return port;
}

function describeListenError(error: NodeJS.ErrnoException, port: number) {
  if (error.code === "EADDRINUSE") {
    return `port ${port} is already in use`;
  }

  return error.code ?? error.message;
}

export function startServer(
  app: Express,
  port: number,
  exit: (code: number) => void = process.exit,
) {
  return app.listen(port, (error?: Error) => {
    if (error) {
      console.error(`ReceiveFlow API failed to start: ${describeListenError(error, port)}`);
      exit(1);
      return;
    }

    console.log(`ReceiveFlow API running on http://localhost:${port}`);
  });
}

type ShutdownOptions = {
  // Runs once every connection has closed, e.g. disconnecting the database.
  onClosed?: () => Promise<void>;
  timeoutMs?: number;
  exit?: (code: number) => void;
  // Where SIGTERM and SIGINT come from: the process, or a stand-in in tests.
  signals?: EventEmitter;
};

// On the first SIGTERM (docker stop) or SIGINT (Ctrl+C) the server stops
// accepting connections and lets active requests finish. Once every
// connection has closed, onClosed runs and the process exits with 0. The
// timeout covers both steps: if requests are still running, or onClosed has
// not settled, after timeoutMs, the remaining connections are closed and it
// exits with 1 straight away. Requests still running at that point skip
// onClosed, which could be held up by those same requests.
//
// After the first signal the handlers are removed, so a second Ctrl+C stops
// the process immediately in the usual way. Returns the shutdown function.
export function installGracefulShutdown(
  server: Server,
  {
    onClosed = async () => {},
    timeoutMs = SHUTDOWN_TIMEOUT_MS,
    exit = process.exit,
    signals = process,
  }: ShutdownOptions = {},
) {
  let shuttingDown = false;
  let finished = false;

  function finish(code: number) {
    if (!finished) {
      finished = true;
      exit(code);
    }
  }

  function shutdown(signal: NodeJS.Signals) {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;

    for (const name of SHUTDOWN_SIGNALS) {
      signals.off(name, shutdown);
    }

    console.log(`ReceiveFlow API shutting down (${signal}); waiting for active requests to finish`);

    const sweep = setInterval(() => server.closeIdleConnections(), IDLE_CONNECTION_SWEEP_MS);
    sweep.unref();

    const timeout = setTimeout(() => {
      clearInterval(sweep);
      console.error(
        `ReceiveFlow API shutdown timed out after ${timeoutMs} ms; closing the remaining connections`,
      );
      server.closeAllConnections();
      finish(1);
    }, timeoutMs);
    // Not unref'd: while onClosed is pending there may be nothing else keeping
    // the process alive, and the timeout must still fire. Every way out of the
    // shutdown clears it or is it, so it never keeps a finished process alive.

    server.close(async () => {
      clearInterval(sweep);

      if (finished) {
        clearTimeout(timeout);
        return;
      }

      // The timeout stays active until onClosed settles, so a database
      // disconnect that hangs still ends with the timeout's exit(1).
      let failed = false;

      try {
        await onClosed();
      } catch {
        failed = true;
      } finally {
        clearTimeout(timeout);
      }

      // The timeout fired while onClosed was running and has already exited.
      if (finished) {
        return;
      }

      if (failed) {
        // No error details: they could include connection settings.
        console.error("ReceiveFlow API shutdown: closing the database connection failed");
        finish(1);
        return;
      }

      console.log("ReceiveFlow API stopped");
      finish(0);
    });
  }

  for (const name of SHUTDOWN_SIGNALS) {
    signals.on(name, shutdown);
  }

  return shutdown;
}
