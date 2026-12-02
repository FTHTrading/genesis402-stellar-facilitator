import { describe, it, expect } from "vitest";
import { settleMainnetBatch, resolveMainnetNetwork } from "../src/mainnet-batch.js";
import { G402_RECEIPT_VERSION } from "../src/batch-receipt.js";

const PAYER = "GABU6RIBNMRZ4CFCZYYQ6RUMJX2O4E3R7C3TCXHIXFA6BAURK6Z2JMX4";
const PAYEE = "GCNAHXKZ4PD7GGE76BXJWV3ZOBDD6OPTC2TR2R3YZ4CX3XR427YQP2IH";
const MAINNET_USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJAEKHM72JN4R3LNVIYHQWAM77OY25E2";

describe("mainnet batch settlement helper", () => {
it("normalizes supported mainnet identifiers", () => {
expect(resolveMainnetNetwork("stellar:pubnet")).toBe("stellar:pubnet");
expect(resolveMainnetNetwork("base")).toBe("eip155:8453");
expect(resolveMainnetNetwork("polygon")).toBe("eip155:137");
expect(resolveMainnetNetwork("solana")).toBe("solana:mainnet");
expect(resolveMainnetNetwork("xrpl")).toBe("xrpl:mainnet");
expect(resolveMainnetNetwork("stellar:testnet")).toBeNull();
});

it("blocks mainnet execution unless liveMainnet is explicitly true with allowedAssets", async () => {
let called = false;
const gated = await settleMainnetBatch(
  {
    network: "stellar:pubnet",
    asset: MAINNET_USDC,
    payer: PAYER,
    allowedAssets: [MAINNET_USDC],
    items: [{ to: PAYEE, amount: "10000" }],
  },
  {
    executeBatch: async () => {
      called = true;
      return { ok: true, txHash: "a".repeat(64) };
    },
  },
);

expect(gated.ok).toBe(false);
expect(gated.errorCode).toBe("mainnet_live_gate_disabled");
expect(called).toBe(false);
});

it("settles when liveMainnet is true and returns a g402-receipt-v1 receipt", async () => {
const res = await settleMainnetBatch(
  {
    network: "stellar:pubnet",
    asset: MAINNET_USDC,
    payer: PAYER,
    payTo: PAYEE,
    liveMainnet: true,
    allowedAssets: [MAINNET_USDC],
    maxTotalAmount: "50000",
    issuedAt: "2026-12-02T13:47:00.000Z",
    items: [{ id: "m-1", to: PAYEE, amount: "10000" }],
  },
  {
    executeBatch: async () => ({
      ok: true,
      txHash: "2b29522d5826717100e8c4752435bfb410a4db3e55d3c42d874c4d7bc25e806f",
      feeStroops: "100",
    }),
  },
);

expect(res.ok).toBe(true);
expect(res.receipt?.version).toBe(G402_RECEIPT_VERSION);
expect(res.receipt?.network).toBe("stellar:pubnet");
expect(res.receipt?.totalAmount).toBe("10000");
});
});
