import { createHash, timingSafeEqual } from "node:crypto";
import { splitCredentials } from "./paywall.js";

export const G402_RECEIPT_VERSION = "g402-receipt-v1" as const;

const ATOMIC_INT_RE = /^(0|[1-9][0-9]{0,77})$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export interface G402ReceiptItem {
  id: string;
  to: string;
  amount: string;
  nonce?: string;
  ref?: string;
}

export interface G402ReceiptV1 {
  version: typeof G402_RECEIPT_VERSION;
  receiptId: string;
  network: string;
  asset: string;
  payer: string;
  payTo: string;
  totalAmount: string;
  items: G402ReceiptItem[];
  txHash?: string;
  nonce?: string;
  issuedAt: string;
  receiptHash: string;
}

export interface BatchTransferItemInput {
  id?: string;
  to: string;
  amount: string | bigint;
  nonce?: string;
  ref?: string;
}

export interface BatchSettleRequest {
  network?: string;
  asset?: string;
  payer: string;
  payTo?: string;
  nonce?: string;
  items: ReadonlyArray<BatchTransferItemInput>;
  maxTotalAmount?: string | bigint;
  maxFeeStroops?: string | bigint;
  deadlineEpochSec?: number;
  issuedAt?: string;
  liveMainnet?: boolean;
}

export interface BatchSettleOutcome {
  ok: boolean;
  status: number;
  errorCode?: string;
  errorMessage?: string;
  txHash?: string;
  totalAmount: string;
  feeStroops: string;
  receipt?: G402ReceiptV1;
}

export interface BatchClientConfig {
  facilitatorUrl: string;
  facilitatorToken?: string;
  network?: string;
  asset?: string;
  payTo?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type VerifyReceiptResult =
  | { valid: true; receipt: G402ReceiptV1 }
  | { valid: false; reason: string };

/**
 * Recompute canonical SHA-256 hash of a `g402-receipt-v1` document.
 * Matches `computeCanonicalReceiptHash` in `@genesis402/stellar-facilitator`.
 */
export function computeG402ReceiptHash(
  fields: Omit<G402ReceiptV1, "version" | "receiptId" | "receiptHash">,
): string {
  const canonical = JSON.stringify({
    version: G402_RECEIPT_VERSION,
    network: fields.network,
    asset: fields.asset,
    payer: fields.payer,
    payTo: fields.payTo,
    totalAmount: fields.totalAmount,
    items: fields.items,
    txHash: fields.txHash ?? null,
    nonce: fields.nonce ?? null,
    issuedAt: fields.issuedAt,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Deterministic verification of a `g402-receipt-v1` receipt:
 * 1. Validates required fields and version.
 * 2. Sums all item amounts using integer-only `BigInt` math and checks equality with `totalAmount`.
 * 3. Recomputes the canonical SHA-256 digest and compares in constant time.
 */
export function verifyG402Receipt(input: unknown): VerifyReceiptResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, reason: "invalid_receipt_object" };
  }
  const r = input as Record<string, unknown>;
  if (r["version"] !== G402_RECEIPT_VERSION) {
    return { valid: false, reason: "unsupported_receipt_version" };
  }
  const requiredStrings = ["receiptId", "network", "asset", "payer", "payTo", "totalAmount", "issuedAt", "receiptHash"] as const;
  for (const field of requiredStrings) {
    if (typeof r[field] !== "string" || (r[field] as string).trim() === "") {
      return { valid: false, reason: `missing_${field}` };
    }
  }
  const totalStr = r["totalAmount"] as string;
  if (!ATOMIC_INT_RE.test(totalStr)) {
    return { valid: false, reason: "invalid_total_amount" };
  }
  const receiptHash = (r["receiptHash"] as string).toLowerCase();
  if (!HEX64_RE.test(receiptHash)) {
    return { valid: false, reason: "invalid_receipt_hash_format" };
  }
  if (!Array.isArray(r["items"]) || r["items"].length === 0) {
    return { valid: false, reason: "invalid_receipt_items" };
  }

  let sum = 0n;
  const items: G402ReceiptItem[] = [];
  for (const rawItem of r["items"]) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      return { valid: false, reason: "invalid_receipt_item" };
    }
    const it = rawItem as Record<string, unknown>;
    if (
      typeof it["id"] !== "string" ||
      typeof it["to"] !== "string" ||
      typeof it["amount"] !== "string" ||
      !ATOMIC_INT_RE.test(it["amount"])
    ) {
      return { valid: false, reason: "invalid_receipt_item" };
    }
    const amt = BigInt(it["amount"]);
    if (amt <= 0n) {
      return { valid: false, reason: "invalid_receipt_item_amount" };
    }
    sum += amt;
    items.push({
      id: it["id"],
      to: it["to"],
      amount: it["amount"],
      ...(typeof it["nonce"] === "string" ? { nonce: it["nonce"] } : {}),
      ...(typeof it["ref"] === "string" ? { ref: it["ref"] } : {}),
    });
  }

  if (sum !== BigInt(totalStr)) {
    return { valid: false, reason: "receipt_total_mismatch" };
  }

  const expectedHash = computeG402ReceiptHash({
    network: r["network"] as string,
    asset: r["asset"] as string,
    payer: r["payer"] as string,
    payTo: r["payTo"] as string,
    totalAmount: totalStr,
    items,
    ...(typeof r["txHash"] === "string" ? { txHash: r["txHash"] } : {}),
    ...(typeof r["nonce"] === "string" ? { nonce: r["nonce"] } : {}),
    issuedAt: r["issuedAt"] as string,
  });

  const a = Buffer.from(receiptHash, "hex");
  const b = Buffer.from(expectedHash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: "receipt_hash_mismatch" };
  }

  const receipt: G402ReceiptV1 = {
    version: G402_RECEIPT_VERSION,
    receiptId: r["receiptId"] as string,
    network: r["network"] as string,
    asset: r["asset"] as string,
    payer: r["payer"] as string,
    payTo: r["payTo"] as string,
    totalAmount: totalStr,
    items,
    ...(typeof r["txHash"] === "string" ? { txHash: r["txHash"] } : {}),
    ...(typeof r["nonce"] === "string" ? { nonce: r["nonce"] } : {}),
    issuedAt: r["issuedAt"] as string,
    receiptHash,
  };
  return { valid: true, receipt };
}

/**
 * Submit a batch settlement request to the facilitator's `POST /settle/batch`
 * and verify the returned `g402-receipt-v1` hash before returning success.
 */
export async function settleBatch(
  cfg: BatchClientConfig,
  request: BatchSettleRequest,
): Promise<BatchSettleOutcome> {
  const fetchImpl = cfg.fetch ?? globalThis.fetch;
  const { base: facilitatorUrl, authorization: urlAuth } = splitCredentials(cfg.facilitatorUrl);
  const authorization = cfg.facilitatorToken ? `Bearer ${cfg.facilitatorToken.trim()}` : urlAuth;
  const timeoutMs = cfg.timeoutMs ?? 18_000;

  const serializedItems = request.items.map((item) => ({
    ...(item.id !== undefined ? { id: item.id } : {}),
    to: item.to,
    amount: typeof item.amount === "bigint" ? item.amount.toString() : item.amount,
    ...(item.nonce !== undefined ? { nonce: item.nonce } : {}),
    ...(item.ref !== undefined ? { ref: item.ref } : {}),
  }));

  const body: Record<string, unknown> = {
    network: request.network ?? cfg.network ?? "",
    asset: request.asset ?? cfg.asset ?? "",
    payer: request.payer,
    ...(request.payTo ?? cfg.payTo ? { payTo: request.payTo ?? cfg.payTo } : {}),
    ...(request.nonce !== undefined ? { nonce: request.nonce } : {}),
    items: serializedItems,
    ...(request.maxTotalAmount !== undefined
      ? { maxTotalAmount: typeof request.maxTotalAmount === "bigint" ? request.maxTotalAmount.toString() : request.maxTotalAmount }
      : {}),
    ...(request.maxFeeStroops !== undefined
      ? { maxFeeStroops: typeof request.maxFeeStroops === "bigint" ? request.maxFeeStroops.toString() : request.maxFeeStroops }
      : {}),
    ...(request.deadlineEpochSec !== undefined ? { deadlineEpochSec: request.deadlineEpochSec } : {}),
    ...(request.issuedAt !== undefined ? { issuedAt: request.issuedAt } : {}),
    ...(request.liveMainnet === true ? { liveMainnet: true } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(`${facilitatorUrl}/settle/batch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    return {
      ok: false,
      status: 502,
      errorCode: "facilitator_unreachable",
      totalAmount: "0",
      feeStroops: "0",
    };
  } finally {
    clearTimeout(timer);
  }

  let parsed: BatchSettleOutcome;
  try {
    parsed = (await res.json()) as BatchSettleOutcome;
  } catch {
    return {
      ok: false,
      status: res.status || 502,
      errorCode: "facilitator_error",
      totalAmount: "0",
      feeStroops: "0",
    };
  }

  if (parsed.ok && parsed.receipt) {
    const check = verifyG402Receipt(parsed.receipt);
    if (!check.valid) {
      return {
        ok: false,
        status: 502,
        errorCode: check.reason,
        errorMessage: "Facilitator returned a batch receipt that failed canonical verification",
        ...(parsed.txHash ? { txHash: parsed.txHash } : {}),
        totalAmount: parsed.totalAmount ?? "0",
        feeStroops: parsed.feeStroops ?? "0",
      };
    }
    return { ...parsed, receipt: check.receipt };
  }

  return {
    ok: Boolean(parsed.ok),
    status: parsed.status ?? res.status,
    ...(parsed.errorCode ? { errorCode: parsed.errorCode } : {}),
    ...(parsed.errorMessage ? { errorMessage: parsed.errorMessage } : {}),
    ...(parsed.txHash ? { txHash: parsed.txHash } : {}),
    totalAmount: parsed.totalAmount ?? "0",
    feeStroops: parsed.feeStroops ?? "0",
    ...(parsed.receipt ? { receipt: parsed.receipt } : {}),
  };
}
