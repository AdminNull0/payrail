// Cloudflare Worker for the hosted Payrail console: static assets + the same
// read-only chain API the local server exposes (see ../server/chain-api.mjs).
import deployment from "../src/deployment.json";
import { handleApi } from "../server/chain-api.mjs";

const ALLOWED = [
  deployment.addresses.treasuryAddress,
  deployment.addresses.vestingAddress,
  deployment.addresses.boardSettingsAddress,
];

export default {
  async fetch(request, env) {
    const api = await handleApi(request, {
      blockfrostProjectId: env.BLOCKFROST_PROJECT_ID,
      koiosToken: env.KOIOS_TOKEN,
      allowedAddresses: ALLOWED,
    });
    return api ?? env.ASSETS.fetch(request);
  },
};
