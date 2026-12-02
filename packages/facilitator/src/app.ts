import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import type { BatchSettlementRunner, NonceRegistry } from "./batch-receipt.js";
import { handleBatchSettleHttp } from "./batch-route.js";
import type { StellarFacilitator } from "./facilitator.js";
import { FacilitatorRequestSchema } from "./types.js";

/** Header a seller sends on /settle to identify its claim; a retry with the same key reads the same outcome. */
export const HEADER_IDEMPOTENCY_KEY = "idempotency-key";
const CLAIM_KEY = /^[A-Za-z0-9_-]{8,128}$/;

export interface AppOptions {
  /**
   * Seller authentication (threat model Elevation.4). When non-empty, /verify,
   * /settle, and /settle/batch require `Authorization: Bearer <token>` with one
   * of these tokens; when empty the API is open (self-host default, put it
   * behind the seller's network). /supported advertises which mode is active.
   * In bearer mode a claim key is scoped to the token that presented it, so one
   * seller cannot read another seller's settlement outcome even with its key.
   */
  sellerTokens?: readonly string[];
  /**
   * Explicit mainnet live-gate for `POST /settle/batch` (FACILITATOR_ENABLE_MAINNET=true).
   * Fail-closed: defaults to false.
   */
  enableMainnet?: boolean;
  /**
   * Optional batch execution runner for `POST /settle/batch`. If omitted,
   * requests fail closed with 502 `no_batch_runner` after validation.
   */
  batchRunner?: BatchSettlementRunner;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();

/**
 * x402 facilitator HTTP API:
 *   GET  /supported  -> { kinds, extensions, signers }  (kinds[].extra.sellerAuth: "open" | "bearer")
 *   POST /verify     -> { isValid, invalidReason?, payer? }
 *   POST /settle     -> { success, transaction, network, payer?, errorReason? }   (Idempotency-Key honoured)
 *                       429 fee_budget_exhausted / seller_fee_budget_exhausted / seller_rate_limited
 *   GET  /health
 * Error bodies carry fixed codes only; submitted values are never echoed.
 */
export function createApp(facilitator: StellarFacilitator, options: AppOptions = {}): Hono {
  const app = new Hono();
  const tokens = (options.sellerTokens ?? []).map((t) => t.trim()).filter(Boolean);
  const tokenHashes = tokens.map(sha256);
  const mode = tokens.length > 0 ? "bearer" : "open";
  const enableMainnet = options.enableMainnet === true;
  const fallbackNonces = new Set<string>();
  const defaultNonceRegistry: NonceRegistry = {
    hasNonce: (key) => fallbackNonces.has(key),
    claimNonce: (key) => {
      fallbackNonces.add(key);
    },
  };
  const batchRunner: BatchSettlementRunner = {
    nonceRegistry: options.batchRunner?.nonceRegistry ?? defaultNonceRegistry,
    ...(options.batchRunner?.executeBatch ? { executeBatch: options.batchRunner.executeBatch } : {}),
    ...(options.batchRunner?.executeSingleItem ? { executeSingleItem: options.batchRunner.executeSingleItem } : {}),
  };
  app.use(
    "*",
    cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: ["content-type", "idempotency-key", "authorization"] }),
  );

  /** Returns the matched token (its digest) or undefined. Hash-then-compare: constant time, no length or index leak. */
  const authenticate = (c: Context): { ok: true; tokenId: string } | { ok: false } => {
    if (mode === "open") return { ok: true, tokenId: "" };
    const header = c.req.header("authorization") ?? "";
    const m = /^Bearer\s+(\S+)$/i.exec(header);
    if (!m) return { ok: false };
    const given = sha256(m[1]!);
    let matched: Buffer | undefined;
    for (const want of tokenHashes) {
      // Compare against every token so timing does not reveal which one matched.
      if (timingSafeEqual(want, given) && !matched) matched = want;
    }
    return matched ? { ok: true, tokenId: matched.toString("hex") } : { ok: false };
  };
  const unauthorized = (c: Context) => c.json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });

  app.get("/", (c) =>
    c.json({
      name: "genesis402-stellar-facilitator",
      network: facilitator.network,
      sellerAuth: mode,
      mainnetEnabled: enableMainnet,
      endpoints: ["/supported", "/verify", "/settle", "/settle/batch", "/health"],
    }),
  );

  app.get("/health", (c) =>
    c.json({
      status: "ok",
      network: facilitator.network,
      signer: facilitator.address,
      sellerAuth: mode,
      mainnetEnabled: enableMainnet,
      ...facilitator.usage(),
    }),
  );

  app.get("/supported", (c) => {
    const s = facilitator.supported();
    return c.json({ ...s, kinds: s.kinds.map((k) => ({ ...k, extra: { ...k.extra, sellerAuth: mode } })) });
  });

  app.post("/verify", async (c) => {
    if (!authenticate(c).ok) return unauthorized(c);
    const parsed = FacilitatorRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const { paymentPayload, paymentRequirements } = parsed.data;
    return c.json(await facilitator.verify(paymentPayload, paymentRequirements));
  });

  app.post("/settle", async (c) => {
    const auth = authenticate(c);
    if (!auth.ok) return unauthorized(c);
    const parsed = FacilitatorRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const { paymentPayload, paymentRequirements } = parsed.data;
    const key = c.req.header(HEADER_IDEMPOTENCY_KEY);
    // Scope the claim to the authenticated seller: the stored key is H(token || key), so another token with the same key never matches.
    const claimKey =
      key && CLAIM_KEY.test(key) ? (auth.tokenId ? createHash("sha256").update(`${auth.tokenId}|${key}`).digest("hex") : key) : undefined;
    // In bearer mode the fee share is keyed by the authenticated token, not by payTo (M-r4-2).
    const result = await facilitator.settle(paymentPayload, paymentRequirements, {
      ...(claimKey ? { claimKey } : {}),
      ...(auth.tokenId ? { sellerId: `token:${auth.tokenId}` } : {}),
    });
    if (
      result.errorReason === "fee_budget_exhausted" ||
      result.errorReason === "seller_fee_budget_exhausted" ||
      result.errorReason === "seller_rate_limited"
    ) {
      return c.json(result, 429, { "retry-after": "600" });
    }
    return c.json(result);
  });

  app.post("/settle/batch", async (c) => {
    const auth = authenticate(c);
    if (!auth.ok) return unauthorized(c);
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return c.json(
        { ok: false, status: 400, errorCode: "invalid_request", totalAmount: "0", feeStroops: "0" },
        400,
      );
    }
    const outcome = await handleBatchSettleHttp(raw as Record<string, unknown>, batchRunner, {
      allowedAssets: [...facilitator.allowedAssets],
      enableMainnet,
      defaultMaxFeeStroops: String(facilitator.maxTransactionFeeStroops),
    });
    return c.json(outcome, outcome.status);
  });

  return app;
}
