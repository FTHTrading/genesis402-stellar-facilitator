import { describe, expect, it } from "vitest";
import {
  buildSettleTransactionOffline,
  transferInvocation,
  STELLAR_TESTNET,
  X402_SETTLE_CONTRACT,
  passphraseFor,
} from "../src/index.js";
import { StellarFacilitator } from "../src/facilitator.js";
import { SqliteNonceStore } from "../src/nonce-store.js";
import { verifyStatic } from "../src/verify.js";
import { CURRENT_LEDGER, facilitator, payer, requirements, seller } from "./helpers.js";
import { MockChain } from "./mock-chain.js";

const TESTNET_SETTLE_CONTRACT = X402_SETTLE_CONTRACT[STELLAR_TESTNET]!;
const OTHER_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const QUOTE_NONCE = "ab".repeat(32);

function t2Requirements(nonce = QUOTE_NONCE) {
  const base = requirements();
  return {
    ...base,
    extra: { ...(base.extra ?? {}), nonce },
  };
}

async function signedT2Payload(
  req = t2Requirements(),
  overrides: Partial<Parameters<typeof buildSettleTransactionOffline>[0]> = {},
) {
  const transaction = await buildSettleTransactionOffline({
    settlementContract: TESTNET_SETTLE_CONTRACT,
    payer: payer.publicKey(),
    signer: payer,
    payTo: req.payTo,
    asset: req.asset,
    amount: req.amount,
    quoteNonce: (req.extra?.["nonce"] as string) ?? QUOTE_NONCE,
    validUntilLedgerSeq: CURRENT_LEDGER + 12,
    networkPassphrase: passphraseFor(req.network),
    ...overrides,
  });
  return {
    x402Version: 2 as const,
    accepted: req,
    payload: { transaction },
  };
}

describe("T2 x402-settle Soroban contract path", () => {
  it("accepts a valid T2 settle payload through verifyStatic, verify, and settle", async () => {
    const req = t2Requirements();
    const payload = await signedT2Payload(req);
    const chain = new MockChain({
      currentLedger: CURRENT_LEDGER,
      facilitatorAddress: facilitator.publicKey(),
      settledEvents: [
        {
          contract: TESTNET_SETTLE_CONTRACT,
          payer: payer.publicKey(),
          seller: req.payTo,
          token: req.asset,
          amount: BigInt(req.amount),
          nonce: QUOTE_NONCE,
          ledger: CURRENT_LEDGER,
        },
      ],
    });
    const f = new StellarFacilitator({
      network: STELLAR_TESTNET,
      signer: facilitator,
      chain,
      nonceStore: new SqliteNonceStore(":memory:"),
    });

    expect(f.supported().kinds[0]?.extra?.["settlementContract"]).toBe(TESTNET_SETTLE_CONTRACT);

    const v = await f.verify(payload, req);
    expect(v).toEqual({ isValid: true, payer: payer.publicKey() });

    const s = await f.settle(payload, req);
    expect(s.success).toBe(true);
    expect(s.transaction).toMatch(/^[0-9a-f]{64}$/);
    expect(s.payer).toBe(payer.publicKey());
  });

  it("rejects wrong settlement contract", async () => {
    const req = t2Requirements();
    const payload = await signedT2Payload(req, { settlementContract: OTHER_CONTRACT });
    const res = verifyStatic(payload, req, {
      networkPassphrase: passphraseFor(STELLAR_TESTNET),
      facilitatorAddresses: new Set([facilitator.publicKey()]),
      currentLedger: CURRENT_LEDGER,
      estimatedLedgerSeconds: 5,
      nonceStore: new SqliteNonceStore(":memory:"),
      settlementContract: TESTNET_SETTLE_CONTRACT,
    });
    expect(res).toMatchObject({ ok: false, reason: "invalid_exact_stellar_payload_wrong_asset" });
  });

  it("rejects extra sub-invocations and missing sub-invocations", async () => {
    const req = t2Requirements();
    const t = transferInvocation(payer.publicKey(), req.payTo, req.asset, req.amount);

    const extra = await signedT2Payload(req, { subInvocations: [t, t] });
    const extraRes = verifyStatic(extra, req, {
      networkPassphrase: passphraseFor(STELLAR_TESTNET),
      facilitatorAddresses: new Set([facilitator.publicKey()]),
      currentLedger: CURRENT_LEDGER,
      estimatedLedgerSeconds: 5,
      nonceStore: new SqliteNonceStore(":memory:"),
      settlementContract: TESTNET_SETTLE_CONTRACT,
    });
    expect(extraRes).toMatchObject({ ok: false, reason: "invalid_exact_stellar_payload_invalid_subinvocations" });

    const missing = await signedT2Payload(req, { subInvocations: [] });
    const missingRes = verifyStatic(missing, req, {
      networkPassphrase: passphraseFor(STELLAR_TESTNET),
      facilitatorAddresses: new Set([facilitator.publicKey()]),
      currentLedger: CURRENT_LEDGER,
      estimatedLedgerSeconds: 5,
      nonceStore: new SqliteNonceStore(":memory:"),
      settlementContract: TESTNET_SETTLE_CONTRACT,
    });
    expect(missingRes).toMatchObject({ ok: false, reason: "invalid_exact_stellar_payload_invalid_subinvocations" });
  });

  it("rejects sub-invocation amount mismatch", async () => {
    const req = t2Requirements();
    const badSub = transferInvocation(payer.publicKey(), req.payTo, req.asset, "999999999");
    const payload = await signedT2Payload(req, { subInvocations: [badSub] });
    const res = verifyStatic(payload, req, {
      networkPassphrase: passphraseFor(STELLAR_TESTNET),
      facilitatorAddresses: new Set([facilitator.publicKey()]),
      currentLedger: CURRENT_LEDGER,
      estimatedLedgerSeconds: 5,
      nonceStore: new SqliteNonceStore(":memory:"),
      settlementContract: TESTNET_SETTLE_CONTRACT,
    });
    expect(res).toMatchObject({ ok: false, reason: "invalid_exact_stellar_payload_auth_mismatch" });
  });

  it("rejects wrong quote nonce and expired contract expiry_ledger", async () => {
    const req = t2Requirements();
    const wrongNoncePayload = await signedT2Payload(req, { quoteNonce: "cd".repeat(32) });
    const nonceRes = verifyStatic(wrongNoncePayload, req, {
      networkPassphrase: passphraseFor(STELLAR_TESTNET),
      facilitatorAddresses: new Set([facilitator.publicKey()]),
      currentLedger: CURRENT_LEDGER,
      estimatedLedgerSeconds: 5,
      nonceStore: new SqliteNonceStore(":memory:"),
      settlementContract: TESTNET_SETTLE_CONTRACT,
    });
    expect(nonceRes).toMatchObject({ ok: false, reason: "invalid_exact_stellar_payload_wrong_nonce" });

    const expiredPayload = await signedT2Payload(req, { expiryLedger: CURRENT_LEDGER - 1 });
    const expRes = verifyStatic(expiredPayload, req, {
      networkPassphrase: passphraseFor(STELLAR_TESTNET),
      facilitatorAddresses: new Set([facilitator.publicKey()]),
      currentLedger: CURRENT_LEDGER,
      estimatedLedgerSeconds: 5,
      nonceStore: new SqliteNonceStore(":memory:"),
      settlementContract: TESTNET_SETTLE_CONTRACT,
    });
    expect(expRes).toMatchObject({ ok: false, reason: "invalid_exact_stellar_signature_expired" });
  });

  it("rejects T2 simulation when settled event is missing", async () => {
    const req = t2Requirements();
    const payload = await signedT2Payload(req);
    const chain = new MockChain({
      currentLedger: CURRENT_LEDGER,
      facilitatorAddress: facilitator.publicKey(),
      settledEvents: [],
    });
    const f = new StellarFacilitator({
      network: STELLAR_TESTNET,
      signer: facilitator,
      chain,
      nonceStore: new SqliteNonceStore(":memory:"),
    });
    const v = await f.verify(payload, req);
    expect(v).toMatchObject({ isValid: false, invalidReason: "invalid_exact_stellar_payload_no_settled_event" });
  });
});
