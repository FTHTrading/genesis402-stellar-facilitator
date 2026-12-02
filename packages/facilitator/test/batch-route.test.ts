import { describe, it, expect } from "vitest";
import { handleBatchSettleHttp } from "../src/batch-route.js";
import { G402_RECEIPT_VERSION } from "../src/batch-receipt.js";

const PAYER = "GABU6RIBNMRZ4CFCZYYQ6RUMJX2O4E3R7C3TCXHIXFA6BAURK6Z2JMX4";
const PAYEE = "GCNAHXKZ4PD7GGE76BXJWV3ZOBDD6OPTC2TR2R3YZ4CX3XR427YQP2IH";
const TEST_ASSET = "CCZWFZVVN24I2L5H44JOGPDLSQHDPB4EMCKYBKEZ6JISBN5NH2OTX6AT";
const MAINNET_ASSET = "CCW67TSZV3SSS2HXMBQ5JFGCKJAEKHM72JN4R3LNVIYHQWAM77OY25E2";

describe("POST /settle/batch HTTP route handler", () => {
  it("settles testnet batches and emits g402-receipt-v1", async () => {
    const out = await handleBatchSettleHttp(
      {
        network: "stellar:testnet",
        asset: TEST_ASSET,
        payer: PAYER,
        items: [{ to: PAYEE, amount: "25000" }],
      },
      {
        executeBatch: async () => ({
          ok: true,
          txHash: "1a19522d5826717100e8c4752435bfb410a4db3e55d3c42d874c4d7bc25e806f",
          feeStroops: "100",
        }),
      },
      { allowedAssets: [TEST_ASSET] },
    );

    expect(out.ok).toBe(true);
    expect(out.status).toBe(200);
    expect(out.receipt?.version).toBe(G402_RECEIPT_VERSION);
  });

  it("blocks mainnet requests unless both server enableMainnet and body liveMainnet are true", async () => {
    const blocked = await handleBatchSettleHttp(
      {
        network: "stellar:pubnet",
        asset: MAINNET_ASSET,
        payer: PAYER,
        liveMainnet: true,
        items: [{ to: PAYEE, amount: "10000" }],
      },
      {
        executeBatch: async () => ({ ok: true, txHash: "a".repeat(64) }),
      },
      { allowedAssets: [MAINNET_ASSET], enableMainnet: false },
    );

    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe(400);
    expect(blocked.errorCode).toBe("mainnet_live_gate_disabled");

    const allowed = await handleBatchSettleHttp(
      {
        network: "stellar:pubnet",
        asset: MAINNET_ASSET,
        payer: PAYER,
        liveMainnet: true,
        items: [{ to: PAYEE, amount: "10000" }],
      },
      {
        executeBatch: async () => ({
          ok: true,
          txHash: "2b29522d5826717100e8c4752435bfb410a4db3e55d3c42d874c4d7bc25e806f",
          feeStroops: "100",
        }),
      },
      { allowedAssets: [MAINNET_ASSET], enableMainnet: true },
    );

    expect(allowed.ok).toBe(true);
    expect(allowed.status).toBe(200);
    expect(allowed.receipt?.network).toBe("stellar:pubnet");
  });
});
