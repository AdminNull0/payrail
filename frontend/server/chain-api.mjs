// Narrow read-only chain API shared by the Vite dev/preview server (`just frontend`)
// and the Cloudflare Worker (hosted console). The browser never talks to a
// provider directly: public Koios sends no CORS headers, and a Blockfrost project
// id must stay server-side.
//
//   GET /api/tip                       -> { time, slot, height, epoch }
//   GET /api/utxos?address=<allowlisted> -> [{ ref, txHash, lovelace, units, datum }]
//
// Only the deployment's own addresses are accepted (no open proxy, no SSRF);
// upstream hosts are fixed constants.

const KOIOS = "https://preprod.koios.rest/api/v1";
const BLOCKFROST = "https://cardano-preprod.blockfrost.io/api/v0";
const TIMEOUT_MS = 15_000;

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": status === 200 ? "public, max-age=10" : "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

async function upstream(url, init, keys) {
  const headers = { Accept: "application/json" };
  if (init?.body) headers["Content-Type"] = "application/json";
  if (url.startsWith(BLOCKFROST)) headers.project_id = keys.blockfrostProjectId;
  if (url.startsWith(KOIOS) && keys.koiosToken) headers.Authorization = `Bearer ${keys.koiosToken}`;
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
  return res.json();
}

async function tip(keys) {
  if (keys.blockfrostProjectId) {
    const b = await upstream(`${BLOCKFROST}/blocks/latest`, undefined, keys);
    return { time: b.time * 1000, slot: b.slot, height: b.height, epoch: b.epoch };
  }
  const [t] = await upstream(`${KOIOS}/tip`, undefined, keys);
  return { time: t.block_time * 1000, slot: t.abs_slot, height: t.block_height, epoch: t.epoch_no };
}

async function utxos(address, keys) {
  if (keys.blockfrostProjectId) {
    const rows = await upstream(`${BLOCKFROST}/addresses/${address}/utxos?count=100`, undefined, keys);
    return Promise.all(
      rows.map(async (u) => {
        const units = {};
        for (const a of u.amount) units[a.unit] = a.quantity;
        let datum = null;
        if (u.inline_datum && u.data_hash) {
          const d = await upstream(`${BLOCKFROST}/scripts/datum/${u.data_hash}`, undefined, keys);
          datum = d.json_value ?? null;
        }
        return { ref: `${u.tx_hash}#${u.output_index}`, txHash: u.tx_hash, lovelace: units.lovelace ?? "0", units, datum };
      }),
    );
  }
  const rows = await upstream(
    `${KOIOS}/address_utxos`,
    { method: "POST", body: JSON.stringify({ _addresses: [address], _extended: true }) },
    keys,
  );
  return rows.map((u) => {
    const units = { lovelace: u.value };
    for (const a of u.asset_list ?? []) units[a.policy_id + (a.asset_name ?? "")] = a.quantity;
    return { ref: `${u.tx_hash}#${u.tx_index}`, txHash: u.tx_hash, lovelace: u.value, units, datum: u.inline_datum?.value ?? null };
  });
}

/**
 * Handle `/api/*`. Returns a Response, or null when the path is not an API path.
 * @param {Request} request
 * @param {{ blockfrostProjectId?: string, koiosToken?: string, allowedAddresses: string[] }} cfg
 */
export async function handleApi(request, cfg) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) return null;
  if (request.method !== "GET") return json(405, { error: "method not allowed" }, { Allow: "GET" });
  const keys = { blockfrostProjectId: (cfg.blockfrostProjectId ?? "").trim(), koiosToken: (cfg.koiosToken ?? "").trim() };
  const provider = keys.blockfrostProjectId ? "blockfrost" : "koios";
  try {
    if (url.pathname === "/api/tip") return json(200, { provider, ...(await tip(keys)) });
    if (url.pathname === "/api/utxos") {
      const address = url.searchParams.get("address") ?? "";
      if (!/^addr_test1[0-9a-z]{50,110}$/.test(address) || !cfg.allowedAddresses.includes(address)) {
        return json(400, { error: "address not served by this console" });
      }
      return json(200, await utxos(address, keys));
    }
    return json(404, { error: "not found" });
  } catch {
    // Fail closed with a generic message: no upstream bodies, keys or stack traces.
    return json(502, { error: `chain provider (${provider}) unavailable` });
  }
}
