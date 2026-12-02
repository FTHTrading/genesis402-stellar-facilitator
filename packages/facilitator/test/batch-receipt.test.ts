import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import {
G402_RECEIPT_VERSION,
settleBatchWithReceipt,
computeCanonicalReceiptHash,
type NonceRegistry,
} from "../src/batch-receipt.js";

const PAYER = "GABU6RIBNMRZ4CFCZYYQ6RUMJX2O4E3R7C3TCXHIXFA6BAURK6Z2JMX4";
const SELLER_A = "GCNAHXKZ4PD7GGE76BXJWV3ZOBDD6OPTC2TR2R3YZ4CX3XR427YQP2IH";
const SELLER_B = "GB6L3STQ5MWBXEAUYAGOMHRN7ZIFA52HX4FRZZVGQLJGE74O3LXCGFQU";
const ASSET = "CCZWFZVVN24I2L5H44JOGPDLSQHDPB4EMCKYBKEZ6JISBN5NH2OTX6AT";

function createInMemoryNonceRegistry(): NonceRegistry {
const seen = new Set<string>();
return {
hasNonce: (key) => seen.has(key),
claimNonce: (key) => {
  seen.add(key);
},
};
}

describe("batch settlement helper and g402-receipt-v1 emitter", () => {
it("settles a multi-item batch atomically and emits a valid g402-receipt-v1 receipt", async () => {
const registry = createInMemoryNonceRegistry();
const res = await settleBatchWithReceipt(
  {
    network: "stellar:testnet",
    asset: ASSET,
    payer: PAYER,
    payTo: SELLER_A,
    nonce: "batch-100",
    allowedAssets: [ASSET],
    maxTotalAmount: "1000000",
    issuedAt: "2026-12-02T13:30:00.000Z",
    items: [
      { id: "op-1", to: SELLER_A, amount: "250000" },
      { id: "op-2", to: SELLER_B, amount: "150000" },
    ],
  },
  {
    nonceRegistry: registry,
    executeBatch: async () => ({
      ok: true,
      txHash: "1a19522d5826717100e8c4752435bfb410a4db3e55d3c42d874c4d7bc25e806f",
      feeStroops: "20000",
    }),
  },
);

expect(res.ok).toBe(true);
expect(res.status).toBe(200);
expect(res.totalAmount).toBe("400000");
expect(res.receipt?.version).toBe(G402_RECEIPT_VERSION);
expect(res.receipt?.totalAmount).toBe("400000");
expect(res.receipt?.items).toHaveLength(2);

const recomputed = computeCanonicalReceiptHash({
  network: res.receipt!.network,
  asset: res.receipt!.asset,
  payer: res.receipt!.payer,
  payTo: res.receipt!.payTo,
  totalAmount: res.receipt!.totalAmount,
  items: res.receipt!.items,
  txHash: res.receipt!.txHash,
  nonce: res.receipt!.nonce,
  issuedAt: res.receipt!.issuedAt,
});
expect(res.receipt?.receiptHash).toBe(recomputed);
expect(res.receipt?.receiptId).toBe(recomputed);

let batchCalls = 0;
const replay = await settleBatchWithReceipt(
  {
    network: "stellar:testnet",
    asset: ASSET,
    payer: PAYER,
    nonce: "batch-100",
    items: [{ id: "op-1", to: SELLER_A, amount: "250000" }],
  },
  {
    nonceRegistry: registry,
    executeBatch: async () => {
      batchCalls += 1;
      return { ok: true, txHash: crypto.randomBytes(32).toString("hex") };
    },
  },
);

expect(replay.ok).toBe(false);
expect(replay.status).toBe(409);
expect(replay.errorCode).toBe("batch_nonce_reused");
expect(batchCalls).toBe(0);
});

it("rejects batches exceeding maxTotalAmount or using disallowed assets before execution", async () => {
let executed = false;
const overCap = await settleBatchWithReceipt(
  {
    network: "stellar:testnet",
    asset: ASSET,
    payer: PAYER,
    maxTotalAmount: "100",
    items: [{ to: SELLER_A, amount: "101" }],
  },
  {
    executeBatch: async () => {
      executed = true;
      return { ok: true, txHash: "a".repeat(64) };
    },
  },
);

expect(overCap.ok).toBe(false);
expect(overCap.status).toBe(400);
expect(overCap.errorCode).toBe("batch_exceeds_max_total");
expect(executed).toBe(false);

const badAsset = await settleBatchWithReceipt(
  {
    network: "stellar:testnet",
    asset: "COTHERASSET0000000000000000000000000000000000000000000000",
    payer: PAYER,
    allowedAssets: [ASSET],
    items: [{ to: SELLER_A, amount: "10" }],
  },
  {
    executeBatch: async () => {
      executed = true;
      return { ok: true, txHash: "b".repeat(64) };
    },
  },
);

expect(badAsset.ok).toBe(false);
expect(badAsset.status).toBe(400);
expect(badAsset.errorCode).toBe("asset_not_allowed");
expect(executed).toBe(false);
});

it("aggregates item amounts in single-item runner mode and stops on failure", async () => {
const partialFail = await settleBatchWithReceipt(
  {
    network: "stellar:testnet",
    asset: ASSET,
    payer: PAYER,
    issuedAt: "2026-12-02T13:35:00.000Z",
    items: [
      { id: "step-1", to: SELLER_A, amount: "50000" },
      { id: "step-2", to: SELLER_B, amount: "75000" },
    ],
  },
  {
    executeSingleItem: async ({ index }) => {
      if (index === 0) {
        return { ok: true, txHash: "1".repeat(64), feeStroops: "10000" };
      }
      return { ok: false, errorCode: "tx_failed", errorMessage: "Second leg rejected" };
    },
  },
);

expect(partialFail.ok).toBe(false);
expect(partialFail.status).toBe(502);
expect(partialFail.errorCode).toBe("tx_failed");
expect(partialFail.receipt).toBeUndefined();
});
});
