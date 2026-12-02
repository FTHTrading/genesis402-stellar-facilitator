import crypto from "node:crypto";

export const G402_RECEIPT_VERSION = "g402-receipt-v1" as const;

const ATOMIC_INT_RE = /^(0|[1-9][0-9]{0,77})$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;

export interface BatchTransferItemInput {
id?: string;
to: string;
amount: string | number | bigint;
nonce?: string;
ref?: string;
}

export interface NormalizedBatchItem {
id: string;
to: string;
amount: string;
nonce?: string;
ref?: string;
}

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

export interface BatchSettlementRequest {
network: string;
asset: string;
payer: string;
payTo?: string;
nonce?: string;
deadlineEpochSec?: number;
nowEpochSec?: number;
allowedAssets?: ReadonlyArray<string>;
maxTotalAmount?: string | number | bigint;
maxFeeStroops?: string | number | bigint;
items: ReadonlyArray<BatchTransferItemInput>;
issuedAt?: string;
}

export interface BatchExecutionResult {
ok: boolean;
txHash?: string;
feeStroops?: string | number | bigint;
itemTxHashes?: string[];
errorCode?: string;
errorMessage?: string;
}

export interface BatchSettlementOutcome {
ok: boolean;
status: 200 | 400 | 409 | 502;
errorCode?: string;
errorMessage?: string;
txHash?: string;
totalAmount: string;
feeStroops: string;
receipt?: G402ReceiptV1;
}

export function sanitizeField(value: unknown, maxLength = 128): string {
if (typeof value !== "string") return "";
const cleaned = value
.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
.replace(/\s+/g, " ")
.trim();
if (!maxLength || maxLength <= 0) return "";
return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

export function parseAtomicInt(value: unknown): bigint | null {
if (typeof value === "bigint") {
return value >= 0n ? value : null;
}
if (typeof value === "number") {
if (!Number.isSafeInteger(value) || value < 0) return null;
return BigInt(value);
}
if (typeof value === "string") {
const trimmed = value.trim();
if (!ATOMIC_INT_RE.test(trimmed)) return null;
return BigInt(trimmed);
}
return null;
}

export function normalizeBatchItems(
rawItems: ReadonlyArray<BatchTransferItemInput>,
fallbackNonce?: string,
): { ok: true; items: NormalizedBatchItem[]; total: bigint } | { ok: false; errorCode: string; errorMessage: string } {
if (!Array.isArray(rawItems) || rawItems.length === 0) {
return {
  ok: false,
  errorCode: "invalid_batch_items",
  errorMessage: "Batch must include at least one transfer item",
};
}

let total = 0n;
const items: NormalizedBatchItem[] = [];

for (let i = 0; i < rawItems.length; i += 1) {
const raw = rawItems[i];
const to = sanitizeField(raw?.to, 128);
const parsedAmount = parseAtomicInt(raw?.amount);
if (!to || parsedAmount === null || parsedAmount <= 0n) {
  return {
    ok: false,
    errorCode: "invalid_batch_item",
    errorMessage: `Invalid recipient or positive integer amount at batch index ${i}`,
  };
}

const id = sanitizeField(raw?.id ?? `item-${i + 1}`, 80) || `item-${i + 1}`;
const nonce = sanitizeField(raw?.nonce ?? fallbackNonce ?? "", 128) || undefined;
const ref = sanitizeField(raw?.ref ?? "", 128) || undefined;

total += parsedAmount;
items.push({
  id,
  to,
  amount: parsedAmount.toString(),
  ...(nonce ? { nonce } : {}),
  ...(ref ? { ref } : {}),
});
}

return { ok: true, items, total };
}

export function computeCanonicalReceiptHash(fields: Omit<G402ReceiptV1, "version" | "receiptId" | "receiptHash">): string {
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
return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function emitG402Receipt(params: {
network: string;
asset: string;
payer: string;
payTo: string;
totalAmount: string;
items: G402ReceiptItem[];
txHash?: string;
nonce?: string;
issuedAt?: string;
receiptId?: string;
}): G402ReceiptV1 {
const txHash = sanitizeField(params.txHash ?? "", 128) || undefined;
const nonce = sanitizeField(params.nonce ?? "", 128) || undefined;
const core: Omit<G402ReceiptV1, "version" | "receiptId" | "receiptHash"> = {
network: sanitizeField(params.network, 64),
asset: sanitizeField(params.asset, 128),
payer: sanitizeField(params.payer, 128),
payTo: sanitizeField(params.payTo, 128),
totalAmount: params.totalAmount,
items: params.items,
...(txHash ? { txHash } : {}),
...(nonce ? { nonce } : {}),
issuedAt: sanitizeField(params.issuedAt ?? new Date().toISOString(), 64),
};

const receiptHash = computeCanonicalReceiptHash(core);
const candidateId = sanitizeField(params.receiptId ?? "", 64).toLowerCase();
const receiptId = HEX64_RE.test(candidateId) ? candidateId : receiptHash;

return {
version: G402_RECEIPT_VERSION,
receiptId,
...core,
receiptHash,
};
}

export interface NonceRegistry {
hasNonce(key: string): boolean | Promise<boolean>;
claimNonce(key: string): void | Promise<void>;
}

export interface BatchSettlementRunner {
nonceRegistry?: NonceRegistry;
executeBatch?: (params: {
network: string;
asset: string;
payer: string;
nonce?: string;
items: NormalizedBatchItem[];
totalAmount: string;
}) => Promise<BatchExecutionResult>;
executeSingleItem?: (params: {
network: string;
asset: string;
payer: string;
item: NormalizedBatchItem;
index: number;
}) => Promise<BatchExecutionResult>;
}

export async function settleBatchWithReceipt(
request: BatchSettlementRequest,
runner: BatchSettlementRunner,
): Promise<BatchSettlementOutcome> {
const network = sanitizeField(request.network, 64);
const asset = sanitizeField(request.asset, 128);
const payer = sanitizeField(request.payer, 128);
const nonce = sanitizeField(request.nonce ?? "", 128) || undefined;

const normalized = normalizeBatchItems(request.items, nonce);
if (!normalized.ok) {
return {
  ok: false,
  status: 400,
  errorCode: normalized.errorCode,
  errorMessage: normalized.errorMessage,
  totalAmount: "0",
  feeStroops: "0",
};
}

const totalAmountStr = normalized.total.toString();

if (!network || !asset || !payer) {
return {
  ok: false,
  status: 400,
  errorCode: "invalid_batch_request",
  errorMessage: "network, asset, and payer are required",
  totalAmount: totalAmountStr,
  feeStroops: "0",
};
}

if (request.allowedAssets && request.allowedAssets.length > 0) {
const allowed = new Set(request.allowedAssets.map((a) => sanitizeField(a, 128)));
if (!allowed.has(asset)) {
  return {
    ok: false,
    status: 400,
    errorCode: "asset_not_allowed",
    errorMessage: `Asset ${asset} is not in allowed asset list`,
    totalAmount: totalAmountStr,
    feeStroops: "0",
  };
}
}

if (
typeof request.deadlineEpochSec === "number" &&
typeof request.nowEpochSec === "number" &&
request.nowEpochSec > request.deadlineEpochSec
) {
return {
  ok: false,
  status: 400,
  errorCode: "batch_expired",
  errorMessage: "Batch deadline has passed",
  totalAmount: totalAmountStr,
  feeStroops: "0",
};
}

if (request.maxTotalAmount !== undefined) {
const cap = parseAtomicInt(request.maxTotalAmount);
if (cap === null) {
  return {
    ok: false,
    status: 400,
    errorCode: "invalid_max_total_amount",
    errorMessage: "maxTotalAmount must be a non-negative integer",
    totalAmount: totalAmountStr,
    feeStroops: "0",
  };
}
if (normalized.total > cap) {
  return {
    ok: false,
    status: 400,
    errorCode: "batch_exceeds_max_total",
    errorMessage: `Batch total ${totalAmountStr} exceeds maxTotalAmount ${cap.toString()}`,
    totalAmount: totalAmountStr,
    feeStroops: "0",
  };
}
}

const nonceKey = nonce ? `${network}:${payer}:${nonce}` : null;
if (nonceKey && runner.nonceRegistry) {
const alreadySeen = await runner.nonceRegistry.hasNonce(nonceKey);
if (alreadySeen) {
  return {
    ok: false,
    status: 409,
    errorCode: "batch_nonce_reused",
    errorMessage: `Batch nonce ${nonce} has already been used`,
    totalAmount: totalAmountStr,
    feeStroops: "0",
  };
}
}

let execResult: BatchExecutionResult;
if (runner.executeBatch) {
execResult = await runner.executeBatch({
  network,
  asset,
  payer,
  ...(nonce ? { nonce } : {}),
  items: normalized.items,
  totalAmount: totalAmountStr,
});
} else if (runner.executeSingleItem) {
const itemHashes: string[] = [];
let feeTotal = 0n;
execResult = { ok: true, itemTxHashes: itemHashes };

for (let i = 0; i < normalized.items.length; i += 1) {
  const item = normalized.items[i]!;
  const stepRes = await runner.executeSingleItem({
    network,
    asset,
    payer,
    item,
    index: i,
  });
  if (!stepRes.ok) {
    execResult = {
      ok: false,
      errorCode: stepRes.errorCode || "batch_item_failed",
      errorMessage: stepRes.errorMessage || `Batch failed at item ${i}`,
      itemTxHashes: itemHashes,
    };
    break;
  }
  if (stepRes.txHash) itemHashes.push(stepRes.txHash);
  if (stepRes.feeStroops !== undefined) {
    const stepFee = parseAtomicInt(stepRes.feeStroops);
    if (stepFee !== null) feeTotal += stepFee;
  }
}
if (execResult.ok) {
  const lastHash = itemHashes[itemHashes.length - 1];
  if (lastHash !== undefined) execResult.txHash = lastHash;
  execResult.feeStroops = feeTotal.toString();
}
} else {
return {
  ok: false,
  status: 502,
  errorCode: "no_batch_runner",
  errorMessage: "No batch or single-item runner configured",
  totalAmount: totalAmountStr,
  feeStroops: "0",
};
}

const feeBig = execResult.feeStroops !== undefined ? parseAtomicInt(execResult.feeStroops) ?? 0n : 0n;
const feeStr = feeBig.toString();

if (request.maxFeeStroops !== undefined) {
const maxFee = parseAtomicInt(request.maxFeeStroops);
if (maxFee !== null && feeBig > maxFee) {
  return {
    ok: false,
    status: 400,
    errorCode: "fee_exceeds_ceiling",
    errorMessage: `Settlement fee ${feeStr} stroops exceeds ceiling ${maxFee.toString()}`,
    totalAmount: totalAmountStr,
    feeStroops: feeStr,
  };
}
}

if (!execResult.ok) {
return {
  ok: false,
  status: 502,
  errorCode: execResult.errorCode || "batch_settlement_failed",
  errorMessage: execResult.errorMessage || "Batch settlement failed",
  ...(execResult.txHash ? { txHash: execResult.txHash } : {}),
  totalAmount: totalAmountStr,
  feeStroops: feeStr,
};
}

if (nonceKey && runner.nonceRegistry) {
await runner.nonceRegistry.claimNonce(nonceKey);
}

const primaryPayTo = sanitizeField(request.payTo ?? normalized.items[0]!.to, 128);
const receipt = emitG402Receipt({
network,
asset,
payer,
payTo: primaryPayTo,
totalAmount: totalAmountStr,
items: normalized.items,
...(execResult.txHash ? { txHash: execResult.txHash } : {}),
...(nonce ? { nonce } : {}),
...(request.issuedAt ? { issuedAt: request.issuedAt } : {}),
});

return {
ok: true,
status: 200,
...(execResult.txHash ? { txHash: execResult.txHash } : {}),
totalAmount: totalAmountStr,
feeStroops: feeStr,
receipt,
};
}
