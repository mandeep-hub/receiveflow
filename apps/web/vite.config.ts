import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv } from "vite";
import { validateApiUrl } from "./src/api/apiUrl.ts";

const DEFAULT_DEV_SERVER_PORT = 5173;
const MAX_PORT = 65535;

// The `yarn dev` port from WEB_DEV_PORT, or 5173 when it is unset or empty.
// Anything else that isn't a valid port throws, so the dev server refuses to
// start instead of listening on the wrong port. WEB_DEV_PORT has no VITE_
// prefix, so it is only read here and never reaches the browser.
export function parseDevServerPort(value: string | undefined): number {
  const text = value?.trim();

  if (!text) {
    return DEFAULT_DEV_SERVER_PORT;
  }

  const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;

  if (port < 1 || port > MAX_PORT) {
    throw new Error(`WEB_DEV_PORT must be a whole number from 1 to ${MAX_PORT}.`);
  }

  return port;
}

export default defineConfig(({ command, mode }) => {
  // Fail `yarn build` straight away when VITE_API_URL is missing or invalid,
  // instead of producing a frontend that cannot reach the API. Reads the same
  // sources as the app: the environment and any .env files in this folder.
  // `yarn dev` is not affected; it falls back to the local API.
  if (command === "build") {
    validateApiUrl(loadEnv(mode, import.meta.dirname, "VITE_").VITE_API_URL);
  }

  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
    // Only `yarn dev` uses this. The API accepts requests only from
    // FRONTEND_ORIGIN (by default http://localhost:5173), so strictPort makes
    // Vite stop with an error if the port is taken, instead of silently moving
    // to another port where login would fail.
    ...(command === "serve" && {
      server: {
        port: parseDevServerPort(
          loadEnv(mode, import.meta.dirname, "WEB_DEV_").WEB_DEV_PORT,
        ),
        strictPort: true,
      },
    }),
  };
});
