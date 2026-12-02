import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { StellarFacilitator } from "../src/facilitator.js";
import { SqliteNonceStore } from "../src/nonce-store.js";
import { SupportedResponseSchema } from "../src/types.js";
import { CURRENT_LEDGER, facilitator, payer, requirements, signedPayload } from "./helpers.js";
import { MockChain } from "./mock-chain.js";

function app() {
  const chain = new MockChain({
    currentLedger: CURRENT_LEDGER,
    facilitatorAddress: facilitator.publicKey(),
  });
  const f = new StellarFacilitator({
    network: "stellar:testnet",
    signer: facilitator,
    chain,
    nonceStore: new SqliteNonceStore(":memory:"),
  });
  return createApp(f);
}

describe("facilitator HTTP API", () => {
  it("GET /supported returns the x402 v2 supported-kinds document", async () => {
    const res = await app().request("/supported");
    expect(res.status).toBe(200);
    const body = SupportedResponseSchema.parse(await res.json());
    expect(body.kinds[0]?.network).toBe("stellar:testnet");
  });

  it("GET /health reports the network and signer", async () => {
    const res = await app().request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "ok",
      network: "stellar:testnet",
      signer: facilitator.publicKey(),
    });
  });

  it("POST /verify rejects a malformed body with 400", async () => {
    const res = await app().request("/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentPayload: {} }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("POST /verify returns isValid for a good payload", async () => {
    const req = requirements();
    const res = await app().request("/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload: await signedPayload(req),
        paymentRequirements: req,
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isValid: true, payer: payer.publicKey() });
  });

  it("POST /verify returns isValid=false with a reason for a bad payload (HTTP 200)", async () => {
    const req = requirements();
    const res = await app().request("/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        paymentPayload: await signedPayload(req, { amount: "5" }),
        paymentRequirements: req,
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      isValid: false,
      invalidReason: "invalid_exact_stellar_payload_wrong_amount",
    });
  });

  it("POST /settle returns the settlement receipt", async () => {
    const req = requirements();
    const res = await app().request("/settle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentPayload: await signedPayload(req), paymentRequirements: req }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; transaction: string; network: string };
    expect(body.success).toBe(true);
    expect(body.transaction).toMatch(/^[0-9a-f]{64}$/);
    expect(body.network).toBe("stellar:testnet");
  });

  it("POST /settle/batch enforces SELLER_TOKENS bearer auth, ALLOWED_ASSETS, and mainnet live-gate", async () => {
    const chain = new MockChain({
      currentLedger: CURRENT_LEDGER,
      facilitatorAddress: facilitator.publicKey(),
    });
    const f = new StellarFacilitator({
      network: "stellar:testnet",
      signer: facilitator,
      chain,
      nonceStore: new SqliteNonceStore(":memory:"),
    });
    const allowedAsset = [...f.allowedAssets][0]!;
    const secured = createApp(f, {
      sellerTokens: ["secret-token-12345"],
      enableMainnet: false,
      batchRunner: {
        executeBatch: async () => ({ ok: true, txHash: "b".repeat(64), feeStroops: "1000" }),
      },
    });

    // Unauthenticated -> 401
    const unauth = await secured.request("/settle/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(unauth.status).toBe(401);

    // Mainnet refused when enableMainnet is false -> 400
    const mainnetDenied = await secured.request("/settle/batch", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer secret-token-12345" },
      body: JSON.stringify({
        network: "stellar:pubnet",
        asset: allowedAsset,
        payer: payer.publicKey(),
        liveMainnet: true,
        items: [{ to: "GDEST1", amount: "100" }],
      }),
    });
    expect(mainnetDenied.status).toBe(400);
    expect(await mainnetDenied.json()).toMatchObject({ ok: false, errorCode: "mainnet_live_gate_disabled" });

    // Asset not in allowlist -> 400
    const badAsset = await secured.request("/settle/batch", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer secret-token-12345" },
      body: JSON.stringify({
        network: "stellar:testnet",
        asset: "CUNALLOWEDASSET",
        payer: payer.publicKey(),
        items: [{ to: "GDEST1", amount: "100" }],
      }),
    });
    expect(badAsset.status).toBe(400);
    expect(await badAsset.json()).toMatchObject({ ok: false, errorCode: "asset_not_allowed" });

    // Valid testnet batch -> 200 with g402-receipt-v1 and replay protection
    const validBody = {
      network: "stellar:testnet",
      asset: allowedAsset,
      payer: payer.publicKey(),
      nonce: "batch-nonce-001",
      items: [
        { to: "GDEST1", amount: "100000" },
        { to: "GDEST2", amount: "250000" },
      ],
    };
    const okRes = await secured.request("/settle/batch", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer secret-token-12345" },
      body: JSON.stringify(validBody),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { ok: boolean; totalAmount: string; receipt: { version: string; receiptHash: string } };
    expect(okJson.ok).toBe(true);
    expect(okJson.totalAmount).toBe("350000");
    expect(okJson.receipt.version).toBe("g402-receipt-v1");
    expect(okJson.receipt.receiptHash).toMatch(/^[0-9a-f]{64}$/);

    // Replay of same nonce -> 409
    const replay = await secured.request("/settle/batch", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer secret-token-12345" },
      body: JSON.stringify(validBody),
    });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ ok: false, errorCode: "batch_nonce_reused" });
  });
});
