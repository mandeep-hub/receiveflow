import app from "./app.js";
import prisma from "./lib/prisma.js";
import { installGracefulShutdown, parsePort, startServer } from "./startServer.js";

let port: number;

try {
  port = parsePort(process.env.PORT);
} catch (error) {
  console.error(`ReceiveFlow API failed to start: ${(error as Error).message}`);
  process.exit(1);
}

const server = startServer(app, port);

// SIGTERM (docker stop) or SIGINT (Ctrl+C): finish active requests, then
// close the database connections before exiting.
installGracefulShutdown(server, { onClosed: () => prisma.$disconnect() });
