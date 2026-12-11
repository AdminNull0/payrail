// Copies the public deployment record (script addresses, policy ids, tx hashes)
// written by the off-chain CLI into the frontend bundle. It holds no secrets.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, "..", "..", "off-chain", "deployments", "preprod.json");
const dst = resolve(here, "..", "src", "deployment.json");
if (!existsSync(src)) {
  console.error(`Missing ${src}: deploy first (just -f off-chain/Justfile payrail-deploy).`);
  process.exit(1);
}
mkdirSync(dirname(dst), { recursive: true });
copyFileSync(src, dst);
console.log("Synced deployment record into src/deployment.json");
