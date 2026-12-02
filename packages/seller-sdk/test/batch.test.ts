import { describe, expect, it } from "vitest";
import { computeG402ReceiptHash, createPaywall, settleBatch, verifyG402Receipt, type G402ReceiptV1 } from "../src/index.js";

function makeValidReceipt(overrides: Partial<G402ReceiptV1> = {}): G402ReceiptV1 {
  const base = {
    network: "stellar:testnet",
    asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    payer: "GPAYER123",
    payTo: "GSELLER123",
    totalAmount: "350000",
    items: [
      { id: "item-1", to: "GSELLER123", amount: "100000" },
      { id: "item-2", to: "GSELLER456", amount: "250000" },
    ],
    txHash: "a".repeat(64),
    nonce: "nonce-1",
    issuedAt: "2026-12-02T12:00:00.000Z",
  };
  const receiptHash = computeG402ReceiptHash(base);
  return {
    version: "g402-receipt-v1",
    receiptId: receiptHash,
    ...base,
    receiptHash,
    ...overrides,
  };
}

describe("seller-sdk batch settlement & g402-receipt-v1 verification", () => {
  it("verifyG402Receipt accepts a valid canonical receipt", () => {
    const receipt = makeValidReceipt();
    const res = verifyG402Receipt(receipt);
    expect(res.valid).toBe(true);
    if (res.valid) {
      expect(res.receipt.totalAmount).toBe("350000");
      expect(res.receipt.receiptHash).toBe(receipt.receiptHash);
    }
  });

  it("verifyG402Receipt rejects tampered totalAmount or hash", () => {
    const tamperedTotal = makeValidReceipt({ totalAmount: "999999" });
    expect(verifyG402Receipt(tamperedTotal)).toEqual({ valid: false, reason: "receipt_total_mismatch" });

    const tamperedHash = makeValidReceipt({ receiptHash: "0".repeat(64) });
    expect(verifyG402Receipt(tamperedHash)).toEqual({ valid: false, reason: "receipt_hash_mismatch" });
  });

  it("paywall.settleBatch sends Authorization Bearer and verifies canonical g402-receipt-v1", async () => {
    const receipt = makeValidReceipt();
    let seenAuth = "";
    let seenUrl = "";
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization") ?? "";
      return new Response(
        JSON.stringify({
          ok: true,
          status: 200,
          txHash: receipt.txHash,
          totalAmount: receipt.totalAmount,
          feeStroops: "1000",
          receipt,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const pw = createPaywall({
      facilitatorUrl: "https://fac.example",
      facilitatorToken: "tok-abc",
      payTo: "GSELLER123",
      network: "stellar:testnet",
      fetch: mockFetch,
    });

    const outcome = await pw.settleBatch({
      payer: "GPAYER123",
      nonce: "nonce-1",
      items: [
        { to: "GSELLER123", amount: 100000n },
        { to: "GSELLER456", amount: "250000" },
      ],
    });

    expect(seenUrl).toBe("https://fac.example/settle/batch");
    expect(seenAuth).toBe("Bearer tok-abc");
    expect(outcome.ok).toBe(true);
    expect(outcome.receipt?.receiptHash).toBe(receipt.receiptHash);
  });

  it("settleBatch fails closed if facilitator returns a tampered receipt", async () => {
    const tampered = makeValidReceipt({ receiptHash: "f".repeat(64) });
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          status: 200,
          txHash: tampered.txHash,
          totalAmount: tampered.totalAmount,
          feeStroops: "1000",
          receipt: tampered,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    const outcome = await settleBatch(
      { facilitatorUrl: "https://fac.example", fetch: mockFetch },
      {
        network: "stellar:testnet",
        asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        payer: "GPAYER123",
        items: [{ to: "GSELLER123", amount: "100000" }],
      },
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(502);
    expect(outcome.errorCode).toBe("receipt_hash_mismatch");
  });
});
