import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";

import deployment from "./src/deployment.json";
// @ts-expect-error plain ESM module shared with the Cloudflare Worker
import { handleApi } from "./server/chain-api.mjs";

/** Serves the read-only `/api/*` chain endpoints from the dev/preview server. */
function chainApi(env: Record<string, string>): Plugin {
  const cfg = {
    blockfrostProjectId: env.BLOCKFROST_PROJECT_ID,
    koiosToken: env.KOIOS_TOKEN,
    allowedAddresses: [
      deployment.addresses.treasuryAddress,
      deployment.addresses.vestingAddress,
      deployment.addresses.boardSettingsAddress,
    ],
  };
  const middleware = async (
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
    next: () => void,
  ) => {
    if (!req.url?.startsWith("/api/")) return next();
    const response: Response = await handleApi(new Request(`http://localhost${req.url}`, { method: req.method }), cfg);
    res.statusCode = response.status;
    response.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(await response.text());
  };
  return {
    name: "payrail-chain-api",
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}

export default defineConfig(({ mode }) => {
  // Server-side only: no VITE_ prefix, so the key never reaches the bundle.
  const env = loadEnv(mode, process.cwd(), "");
  return {
    plugins: [react(), chainApi(env)],
    server: { port: 5173, strictPort: false },
    build: { target: "es2022", sourcemap: false },
  };
});
