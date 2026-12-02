import {
settleBatchWithReceipt,
type BatchSettlementRequest,
type BatchSettlementRunner,
type BatchSettlementOutcome,
} from "./batch-receipt.js";

export type MainnetNetworkId =
| "eip155:8453"
| "eip155:137"
| "solana:mainnet"
| "stellar:pubnet"
| "xrpl:mainnet";

export const MAINNET_NETWORKS: Readonly<Record<string, MainnetNetworkId>> = Object.freeze({
base: "eip155:8453",
"eip155:8453": "eip155:8453",
polygon: "eip155:137",
"eip155:137": "eip155:137",
solana: "solana:mainnet",
"solana:mainnet": "solana:mainnet",
stellar: "stellar:pubnet",
"stellar:pubnet": "stellar:pubnet",
xrpl: "xrpl:mainnet",
"xrpl:mainnet": "xrpl:mainnet",
});

export function resolveMainnetNetwork(input: string | number | undefined): MainnetNetworkId | null {
if (input === undefined || input === null) return null;
const key = String(input).trim().toLowerCase();
return MAINNET_NETWORKS[key] ?? null;
}

export interface MainnetBatchOptions extends BatchSettlementRequest {
liveMainnet?: boolean;
}

export async function settleMainnetBatch(
options: MainnetBatchOptions,
runner: BatchSettlementRunner,
): Promise<BatchSettlementOutcome> {
const resolved = resolveMainnetNetwork(options.network);
if (!resolved) {
return {
  ok: false,
  status: 400,
  errorCode: "unsupported_mainnet_network",
  errorMessage: "Requested network is not a supported mainnet identifier",
  totalAmount: "0",
  feeStroops: "0",
};
}

if (options.liveMainnet !== true) {
return {
  ok: false,
  status: 400,
  errorCode: "mainnet_live_gate_disabled",
  errorMessage: "Set liveMainnet: true after verifying allowlists and caps to submit mainnet settlements",
  totalAmount: "0",
  feeStroops: "0",
};
}

if (!options.allowedAssets || options.allowedAssets.length === 0) {
return {
  ok: false,
  status: 400,
  errorCode: "mainnet_requires_allowlist",
  errorMessage: "Mainnet settlements require a non-empty allowedAssets list",
  totalAmount: "0",
  feeStroops: "0",
};
}

return settleBatchWithReceipt(
{
  ...options,
  network: resolved,
},
runner,
);
}
