import {
  settleBatchWithReceipt,
  type BatchSettlementRequest,
  type BatchSettlementRunner,
  type BatchSettlementOutcome,
} from "./batch-receipt.js";
import { resolveMainnetNetwork, settleMainnetBatch } from "./mainnet-batch.js";

export interface BatchRouteEnvConfig {
  allowedAssets: ReadonlyArray<string>;
  enableMainnet?: boolean;
  defaultMaxTotalAmount?: string;
  defaultMaxFeeStroops?: string;
}

export async function handleBatchSettleHttp(
  body: Record<string, unknown>,
  runner: BatchSettlementRunner,
  config: BatchRouteEnvConfig,
): Promise<BatchSettlementOutcome> {
  const network = typeof body?.network === "string" ? body.network.trim() : "";
  const asset = typeof body?.asset === "string" ? body.asset.trim() : "";
  const payer = typeof body?.payer === "string" ? body.payer.trim() : "";
  const payTo = typeof body?.payTo === "string" ? body.payTo.trim() : undefined;
  const nonce = typeof body?.nonce === "string" ? body.nonce.trim() : undefined;
  const issuedAt = typeof body?.issuedAt === "string" ? body.issuedAt.trim() : undefined;

  const items = Array.isArray(body?.items)
    ? (body.items as BatchSettlementRequest["items"])
    : [];

  const maxTotalAmount =
    body?.maxTotalAmount !== undefined
      ? (body.maxTotalAmount as string | number | bigint)
      : config.defaultMaxTotalAmount;

  const maxFeeStroops =
    body?.maxFeeStroops !== undefined
      ? (body.maxFeeStroops as string | number | bigint)
      : config.defaultMaxFeeStroops;

  const baseReq: BatchSettlementRequest = {
    network,
    asset,
    payer,
    ...(payTo ? { payTo } : {}),
    ...(nonce ? { nonce } : {}),
    allowedAssets: config.allowedAssets,
    ...(maxTotalAmount !== undefined ? { maxTotalAmount } : {}),
    ...(maxFeeStroops !== undefined ? { maxFeeStroops } : {}),
    items,
    ...(issuedAt ? { issuedAt } : {}),
    ...(typeof body?.deadlineEpochSec === "number" ? { deadlineEpochSec: body.deadlineEpochSec } : {}),
    nowEpochSec: Math.floor(Date.now() / 1000),
  };

  if (resolveMainnetNetwork(network) !== null) {
    const liveMainnet = config.enableMainnet === true && body?.liveMainnet === true;
    return settleMainnetBatch(
      {
        ...baseReq,
        liveMainnet,
      },
      runner,
    );
  }

  return settleBatchWithReceipt(baseReq, runner);
}
