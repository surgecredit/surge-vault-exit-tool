import * as bitcoin from "bitcoinjs-lib";
import { ACTIVE_NETWORK_CONFIG, APP_CONFIG } from "./config";

// Deadline for every Esplora and fee call.
const FETCH_TIMEOUT_MS = 15_000;
const BROADCAST_TIMEOUT_MS = 30_000;

function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

// A higher rate means the fee source is wrong.
export const MAX_FEE_RATE_SAT_VB = 2000;

export const NETWORK = APP_CONFIG.mainnet
  ? bitcoin.networks.bitcoin
  : bitcoin.networks.testnet;

const BTC_API = ACTIVE_NETWORK_CONFIG.btcApi;
const BTC_ESPLORA_API = ACTIVE_NETWORK_CONFIG.btcEsploraApi;
export const BTC_EXPLORER = ACTIVE_NETWORK_CONFIG.explorer;
export const NETWORK_LABEL = ACTIVE_NETWORK_CONFIG.networkLabel;
export const IS_MAINNET = APP_CONFIG.mainnet;

export type Utxo = {
  txid: string;
  vout: number;
  value: number;
  status: EsploraTxStatus;
};

export type EsploraTxStatus = {
  confirmed: boolean;
  block_height?: number;
  block_hash?: string;
  block_time?: number;
};

export type EsploraTxVin = {
  txid: string;
  vout: number;
  prevout?: {
    scriptpubkey_address?: string;
    value?: number;
  };
  witness?: string[];
};

export type EsploraTxVout = {
  scriptpubkey_address?: string;
  value: number;
};

export type EsploraTx = {
  txid: string;
  status: EsploraTxStatus;
  vin: EsploraTxVin[];
  vout: EsploraTxVout[];
};

/**
 * Fetch UTXOs for an address from the Esplora API.
 */
export async function getUtxos(address: string): Promise<Utxo[]> {
  const res = await fetchWithTimeout(`${BTC_ESPLORA_API}/address/${address}/utxo`);
  if (res.ok) return res.json();
  // Esplora refuses an address with too many unspent outputs (500 by default) or
  // too much history to scan, which anyone can cause by sending dust. The paged
  // history has no such limit.
  const reason = await res.text();
  if (res.status === 400 && /too (many|large)/i.test(reason)) {
    const expected = await getConfirmedTxCount(address);
    const txs = await getAllAddressTxs(address);
    // Esplora answers a page it cannot place (a server one block behind, a reorg)
    // with an empty list, the same as the end. The oldest deposits would go missing.
    const walked = new Set(txs.filter((tx) => tx.status.confirmed).map((tx) => tx.txid)).size;
    if (expected !== null && walked < expected) {
      throw new Error(`Vault history is incomplete (${walked} of ${expected} transactions). Refresh to try again.`);
    }
    return utxosFromTxs(address, txs);
  }
  throw new Error(`Failed to fetch UTXOs: ${reason || res.statusText}`);
}

/** Null when Esplora refuses the address here too; the walk's own end check still applies. */
async function getConfirmedTxCount(address: string): Promise<number | null> {
  const url = `${BTC_ESPLORA_API}/address/${address}`;
  const probe = await fetchWithTimeout(url);
  if (probe.status === 400) return null;
  const res = probe.ok ? probe : await fetchPage(url);
  const count = (await res.json())?.chain_stats?.tx_count;
  if (!Number.isInteger(count)) throw new Error("Failed to fetch the vault transaction count");
  return count;
}

const PAGE_TRIES = 3;

/** GET with retries: a long history is many calls, and one failure would restart it. */
async function fetchPage(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let failure: Error;
    try {
      const res = await fetchWithTimeout(url, init);
      if (res.ok) return res;
      failure = new Error(`Failed to fetch txs: ${res.status} ${res.statusText}`);
      if (res.status !== 429 && res.status < 500) attempt = PAGE_TRIES;
    } catch (err) {
      failure = err as Error;
    }
    if (attempt >= PAGE_TRIES) throw failure;
    await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
  }
}

/** Outputs paid to the address that no transaction in its full history spends. */
export function utxosFromTxs(address: string, txs: EsploraTx[]): Utxo[] {
  const spent = new Set<string>();
  for (const tx of txs) {
    for (const vin of tx.vin) spent.add(`${vin.txid}:${vin.vout}`);
  }
  const utxos = new Map<string, Utxo>();
  for (const tx of txs) {
    tx.vout.forEach((out, vout) => {
      const key = `${tx.txid}:${vout}`;
      if (out.scriptpubkey_address !== address || spent.has(key)) return;
      utxos.set(key, { txid: tx.txid, vout, value: out.value, status: tx.status });
    });
  }
  return Array.from(utxos.values());
}

/**
 * Fetch the recent transaction history for an address from the Esplora API.
 */
export async function getAddressTxs(address: string): Promise<EsploraTx[]> {
  const res = await fetchPage(`${BTC_ESPLORA_API}/address/${address}/txs`);
  return res.json();
}

/**
 * Fetch the full transaction history for an address. Esplora returns the
 * newest confirmed transactions one page at a time, so follow /txs/chain
 * until it comes back empty.
 */
export function getAllAddressTxs(address: string): Promise<EsploraTx[]> {
  // The history list and the UTXO fallback ask at the same time: walk it once.
  const running = historyWalks.get(address);
  if (running) return running;
  const walk = walkAddressTxs(address).finally(() => historyWalks.delete(address));
  historyWalks.set(address, walk);
  return walk;
}

// Esplora's page size. An empty page after a full one is either the end or a server
// that does not know the last transaction yet, so ask again before believing it.
const CHAIN_PAGE_SIZE = 25;
const END_CHECKS = 2;

const historyWalks = new Map<string, Promise<EsploraTx[]>>();

async function walkAddressTxs(address: string): Promise<EsploraTx[]> {
  const txs = await getAddressTxs(address);
  let page = txs.filter((tx) => tx.status.confirmed);
  const seen = new Set<string>();
  while (page.length > 0) {
    const lastSeen = page[page.length - 1].txid;
    if (seen.has(lastSeen)) break;
    seen.add(lastSeen);
    const wasFull = page.length >= CHAIN_PAGE_SIZE;
    const next = `${BTC_ESPLORA_API}/address/${address}/txs/chain/${lastSeen}`;
    page = await (await fetchPage(next)).json();
    for (let check = 0; wasFull && page.length === 0 && check < END_CHECKS; check++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      // Esplora lets browsers cache a page for 10 s, which would repeat the same answer.
      page = await (await fetchPage(next, { cache: "no-store" })).json();
    }
    txs.push(...page);
  }
  return txs;
}

/**
 * Get the current tip block height.
 */
export async function getTipHeight(): Promise<number> {
  const res = await fetchWithTimeout(`${BTC_ESPLORA_API}/blocks/tip/height`);
  if (!res.ok) throw new Error(`Failed to fetch tip height: ${res.statusText}`);
  const text = await res.text();
  return parseInt(text, 10);
}

/**
 * Broadcast a raw transaction hex to the network.
 * Returns the txid on success.
 */
export async function pushTx(rawTxHex: string): Promise<string> {
  const res = await fetchWithTimeout(
    `${BTC_ESPLORA_API}/tx`,
    {
      method: "POST",
      body: rawTxHex,
      headers: { "Content-Type": "text/plain" },
    },
    BROADCAST_TIMEOUT_MS,
  );
  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Failed to broadcast tx: ${errorText}`);
  }
  return res.text();
}

/**
 * Fetch the fee rate recommendations.
 */
export async function getFeeRates(): Promise<{
  fastestFee: number;
  halfHourFee: number;
  hourFee: number;
  economyFee: number;
  minimumFee: number;
}> {
  // No fallback rate: a guessed 1 sat/vB can strand a signed exit in the mempool.
  const res = await fetchWithTimeout(`${BTC_API}/v1/fees/recommended`);
  if (!res.ok) {
    throw new Error(
      `Could not get a fee rate (${res.status}). Try again in a minute.`,
    );
  }
  const rates = await res.json();
  const rate = rates?.halfHourFee;
  if (
    typeof rate !== "number" ||
    !Number.isFinite(rate) ||
    rate < 1 ||
    rate > MAX_FEE_RATE_SAT_VB
  ) {
    throw new Error(
      `Fee source returned an implausible rate (${String(rate)} sat/vB). Not building the transaction.`,
    );
  }
  return rates;
}

// Largest sweep handed to a wallet. Well inside the 400k weight relay limit.
export const MAX_SWEEP_INPUTS = 200;

// Refuse to build a sweep that spends more than this share of the vault on fees.
export const MAX_FEE_SHARE = 0.2;

/**
 * Pick what one sweep spends: largest first, only outputs worth more than the fee
 * to spend them, and as many as fit under MAX_FEE_SHARE. Dust sent to the vault can
 * then never push the sweep over the limit or lower what the user receives.
 */
export function selectSweepUtxos(
  utxos: Utxo[],
  feeRate: number,
): { selected: Utxo[]; uneconomic: number; remaining: number } {
  const inputVsize = estimateExitTxVsize(2, false) - estimateExitTxVsize(1, false);
  const worth = utxos
    .filter((u) => u.value > inputVsize * feeRate)
    .sort((a, b) => b.value - a.value);
  const batch = worth.slice(0, MAX_SWEEP_INPUTS);
  let total = 0;
  let count = 0;
  batch.forEach((u, i) => {
    total += u.value;
    if (estimateExitTxVsize(i + 1, false) * feeRate <= total * MAX_FEE_SHARE) count = i + 1;
  });
  // A batch cut short by the fee limit means every smaller output is too costly too.
  const remaining = count === batch.length ? worth.length - count : 0;
  return {
    selected: batch.slice(0, count),
    uneconomic: utxos.length - count - remaining,
    remaining,
  };
}

/**
 * Estimate the transaction virtual size for a Taproot script-path spend.
 * This is a simplified estimation for the exit script path.
 *
 * Exit script: CSV + DROP + pubkey + CHECKSIG = ~40 bytes script
 * Merkle depth for exit: 2 (2 hashes in control block)
 * Signatures: 1 (user only)
 */
export function estimateExitTxVsize(
  inputCount: number,
  hasChange: boolean,
): number {
  const outputCount = hasChange ? 2 : 1;

  // Base transaction overhead
  const txOverhead = 10.5; // version(4) + marker(0.25) + flag(0.25) + locktime(4) + segwit_discount

  // Input size (non-witness)
  const inputBase = 41; // prevout(36) + scriptSig_len(1) + sequence(4)

  // Output size
  const outputSize = 43; // value(8) + scriptPubKey(1+34) for P2TR

  // Witness for Taproot script-path exit:
  // - 1 Schnorr signature: 64 bytes
  // - Exit script: ~40 bytes
  // - Control block: 33 + 32*merkle_depth = 33 + 64 = 97 bytes
  // - witness item count: 1 byte
  // - length prefixes: ~4 bytes
  const witnessPerInput = 64 + 40 + 97 + 5; // ~206 bytes

  // Calculate weight
  const baseSize =
    txOverhead +
    1 + // input count varint
    inputCount * inputBase +
    1 + // output count varint
    outputCount * outputSize;

  const witnessSize = inputCount * witnessPerInput;

  // Weight = base * 4 + witness (witness already at 1x discount)
  const weight = baseSize * 4 + witnessSize;
  const vsize = Math.ceil(weight / 4);

  return vsize;
}
