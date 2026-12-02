import {
  Address,
  Keypair,
  Transaction,
  TransactionBuilder,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  nativeToScVal,
  scValToNative,
  xdr,
  type Operation,
} from "@stellar/stellar-sdk";
import {
  SCHEME_EXACT,
  SIGNATURE_EXPIRATION_LEDGER_TOLERANCE,
  SUPPORTED_X402_VERSION,
  isStellarNetwork,
} from "./constants.js";
import type { NonceStore } from "./nonce-store.js";
import { ExactStellarPayloadSchema, type PaymentPayload, type PaymentRequirements } from "./types.js";

const HEX64_RE = /^[0-9a-f]{64}$/;

export interface StaticContext {
  networkPassphrase: string;
  /** Every address the facilitator controls (settlement signers, fee-bump signer). */
  facilitatorAddresses: ReadonlySet<string>;
  currentLedger: number;
  estimatedLedgerSeconds: number;
  nonceStore: NonceStore;
  /** Optional allowlisted `x402-settle` Soroban settlement contract for T2 payloads. */
  settlementContract?: string;
}

export type StaticResult =
  | {
      ok: true;
      mode: "t1" | "t2";
      payer: string;
      nonce: string;
      quoteNonce?: string;
      expirationLedger: number;
      transaction: Transaction;
      invokeOp: Operation.InvokeHostFunction;
      authEntry: xdr.SorobanAuthorizationEntry;
    }
  | { ok: false; reason: string; message?: string; payer?: string; nonce?: string };

function fail(reason: string, payer?: string, message?: string): StaticResult {
  return { ok: false, reason, ...(payer ? { payer } : {}), ...(message ? { message } : {}) };
}

/**
 * Address credentials for the legacy `sorobanCredentialsAddress` arm and the
 * CAP-71 `sorobanCredentialsAddressV2` arm. Source-account and delegated
 * credentials return undefined and are rejected by the caller.
 */
export function addressCredentials(
  creds: xdr.SorobanCredentials,
): xdr.SorobanAddressCredentials | undefined {
  if (creds.type === "sorobanCredentialsAddress") return creds.address;
  if (creds.type === "sorobanCredentialsAddressV2") return creds.addressV2;
  return undefined;
}

/**
 * Every check that needs no network access, in the order the x402 Stellar
 * `exact` scheme lists them: protocol fields, transaction structure, transfer
 * arguments, facilitator safety, auth entry structure, expiry window, local
 * Ed25519 verification of the payer's signature, and nonce replay.
 *
 * Simulation and event checks happen afterwards in `StellarFacilitator`.
 */
export function verifyStatic(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  ctx: StaticContext,
): StaticResult {
  if (payload.x402Version !== SUPPORTED_X402_VERSION) return fail("invalid_x402_version");
  if (payload.accepted.scheme !== SCHEME_EXACT || requirements.scheme !== SCHEME_EXACT) {
    return fail("unsupported_scheme");
  }
  if (payload.accepted.network !== requirements.network) return fail("network_mismatch");
  if (!isStellarNetwork(requirements.network)) return fail("invalid_network");
  if (!/^\d+$/.test(requirements.amount)) return fail("invalid_exact_stellar_payload_wrong_amount");

  const parsed = ExactStellarPayloadSchema.safeParse(payload.payload);
  if (!parsed.success) return fail("invalid_exact_stellar_payload_malformed");

  let transaction: Transaction;
  try {
    const env = TransactionBuilder.fromXDR(parsed.data.transaction, ctx.networkPassphrase);
    if (!(env instanceof Transaction)) return fail("invalid_exact_stellar_payload_malformed");
    transaction = env;
  } catch {
    return fail("invalid_exact_stellar_payload_malformed");
  }

  if (transaction.operations.length !== 1) {
    return fail("invalid_exact_stellar_payload_wrong_operation");
  }
  const operation = transaction.operations[0]!;
  if (operation.type !== "invokeHostFunction") {
    return fail("invalid_exact_stellar_payload_wrong_operation");
  }
  if (
    ctx.facilitatorAddresses.has(transaction.source) ||
    ctx.facilitatorAddresses.has(operation.source ?? "")
  ) {
    return fail("invalid_exact_stellar_payload_unsafe_tx_or_op_source");
  }

  const invokeOp = operation as Operation.InvokeHostFunction;
  const func = invokeOp.func;
  if (func.type !== "hostFunctionTypeInvokeContract") {
    return fail("invalid_exact_stellar_payload_wrong_operation");
  }
  const invokeArgs = func.invokeContract;
  const contractAddress = Address.fromScAddress(invokeArgs.contractAddress).toString();
  const functionName = invokeArgs.functionName.toString();
  const args = invokeArgs.args;

  const isT2 = Boolean(ctx.settlementContract && contractAddress === ctx.settlementContract);
  if (!isT2 && contractAddress !== requirements.asset) {
    return fail("invalid_exact_stellar_payload_wrong_asset");
  }

  let from: string;
  let quoteNonce: string | undefined;
  let contractExpiryLedger: number | undefined;
  let expectedSubInvocationXdr: string | undefined;

  if (!isT2) {
    // T1 direct SEP-41 token.transfer(from, to, amount)
    if (functionName !== "transfer" || args.length !== 3) {
      return fail("invalid_exact_stellar_payload_wrong_function_name");
    }
    let rawFrom: unknown;
    let rawTo: unknown;
    let rawAmount: unknown;
    try {
      rawFrom = scValToNative(args[0]!);
      rawTo = scValToNative(args[1]!);
      rawAmount = scValToNative(args[2]!);
    } catch {
      return fail("invalid_exact_stellar_payload_malformed");
    }
    if (typeof rawFrom !== "string" || typeof rawTo !== "string" || typeof rawAmount !== "bigint") {
      return fail("invalid_exact_stellar_payload_malformed");
    }
    if (ctx.facilitatorAddresses.has(rawFrom)) {
      return fail("invalid_exact_stellar_payload_facilitator_is_payer");
    }
    if (ctx.facilitatorAddresses.has(rawTo) || ctx.facilitatorAddresses.has(requirements.payTo)) {
      return fail("invalid_exact_stellar_payload_facilitator_is_recipient", rawFrom);
    }
    if (rawTo !== requirements.payTo) return fail("invalid_exact_stellar_payload_wrong_recipient", rawFrom);
    if (rawAmount !== BigInt(requirements.amount)) {
      return fail("invalid_exact_stellar_payload_wrong_amount", rawFrom);
    }
    from = rawFrom;
  } else {
    // T2 x402-settle.settle(payer, seller, token, amount, nonce, expiry_ledger)
    if (functionName !== "settle" || args.length !== 6) {
      return fail("invalid_exact_stellar_payload_wrong_function_name");
    }
    let rawPayer: unknown;
    let rawSeller: unknown;
    let rawToken: unknown;
    let rawAmount: unknown;
    let rawNonce: unknown;
    let rawExpiry: unknown;
    try {
      rawPayer = scValToNative(args[0]!);
      rawSeller = scValToNative(args[1]!);
      rawToken = scValToNative(args[2]!);
      rawAmount = scValToNative(args[3]!);
      rawNonce = scValToNative(args[4]!);
      rawExpiry = scValToNative(args[5]!);
    } catch {
      return fail("invalid_exact_stellar_payload_malformed");
    }
    if (
      typeof rawPayer !== "string" ||
      typeof rawSeller !== "string" ||
      typeof rawToken !== "string" ||
      typeof rawAmount !== "bigint" ||
      !(rawNonce instanceof Uint8Array) ||
      rawNonce.length !== 32 ||
      typeof rawExpiry !== "number" ||
      !Number.isSafeInteger(rawExpiry) ||
      rawExpiry < 0
    ) {
      return fail("invalid_exact_stellar_payload_malformed");
    }
    if (ctx.facilitatorAddresses.has(rawPayer)) {
      return fail("invalid_exact_stellar_payload_facilitator_is_payer");
    }
    if (ctx.facilitatorAddresses.has(rawSeller) || ctx.facilitatorAddresses.has(requirements.payTo)) {
      return fail("invalid_exact_stellar_payload_facilitator_is_recipient", rawPayer);
    }
    if (rawToken !== requirements.asset) return fail("invalid_exact_stellar_payload_wrong_asset", rawPayer);
    if (rawSeller !== requirements.payTo) return fail("invalid_exact_stellar_payload_wrong_recipient", rawPayer);
    if (rawAmount !== BigInt(requirements.amount)) {
      return fail("invalid_exact_stellar_payload_wrong_amount", rawPayer);
    }
    const nonceHex = Buffer.from(rawNonce).toString("hex");
    const expectedNonce =
      typeof requirements.extra?.["nonce"] === "string"
        ? requirements.extra["nonce"].trim().toLowerCase()
        : "";
    if (!HEX64_RE.test(expectedNonce) || nonceHex !== expectedNonce) {
      return fail("invalid_exact_stellar_payload_wrong_nonce", rawPayer);
    }
    from = rawPayer;
    quoteNonce = nonceHex;
    contractExpiryLedger = rawExpiry;
    expectedSubInvocationXdr = new xdr.InvokeContractArgs({
      contractAddress: new Address(requirements.asset).toScAddress(),
      functionName: "transfer",
      args: [
        new Address(rawPayer).toScVal(),
        new Address(requirements.payTo).toScVal(),
        nativeToScVal(BigInt(requirements.amount), { type: "i128" }),
      ],
    }).toXDR("base64");
  }

  const auth = invokeOp.auth ?? [];
  if (auth.length === 0) return fail("invalid_exact_stellar_payload_no_auth_entries", from);

  const expectedInvocation = invokeArgs.toXDR("base64");
  let payerEntry: xdr.SorobanAuthorizationEntry | undefined;
  for (const entry of auth) {
    const creds = addressCredentials(entry.credentials);
    if (!creds) return fail("invalid_exact_stellar_payload_unsupported_credential_type", from);
    const authAddress = Address.fromScAddress(creds.address).toString();
    if (ctx.facilitatorAddresses.has(authAddress)) {
      return fail("invalid_exact_stellar_payload_facilitator_in_auth", from);
    }
    const root = entry.rootInvocation;
    if (
      root.function.type !== "sorobanAuthorizedFunctionTypeContractFn" ||
      root.function.contractFn.toXDR("base64") !== expectedInvocation
    ) {
      return fail("invalid_exact_stellar_payload_auth_mismatch", from);
    }
    if (!isT2) {
      if (root.subInvocations.length > 0) {
        return fail("invalid_exact_stellar_payload_has_subinvocations", from);
      }
    } else {
      if (root.subInvocations.length !== 1) {
        return fail("invalid_exact_stellar_payload_invalid_subinvocations", from);
      }
      const sub = root.subInvocations[0]!;
      if (
        sub.subInvocations.length > 0 ||
        sub.function.type !== "sorobanAuthorizedFunctionTypeContractFn" ||
        sub.function.contractFn.toXDR("base64") !== expectedSubInvocationXdr
      ) {
        return fail("invalid_exact_stellar_payload_auth_mismatch", from);
      }
    }
    if (authAddress === from) {
      if (payerEntry) return fail("invalid_exact_stellar_payload_duplicate_payer_auth", from);
      payerEntry = entry;
    }
  }
  if (!payerEntry) return fail("invalid_exact_stellar_payload_missing_payer_auth", from);

  const creds = addressCredentials(payerEntry.credentials)!;
  const expirationLedger = creds.signatureExpirationLedger;
  const info = inspectAuthEntry(payerEntry);
  const signer = info.signers[0];
  const signatures = signer?.signatures ?? null;
  if (!signer?.signed || !signatures || signatures.length !== 1) {
    return fail("invalid_exact_stellar_payload_bad_signature", from);
  }
  const sig = signatures[0]!;
  let signatureValid = false;
  try {
    const preimage = buildAuthorizationEntryPreimage(
      payerEntry,
      expirationLedger,
      ctx.networkPassphrase,
    );
    const digest = hash(preimage.toXDR());
    signatureValid =
      sig.publicKey === from && Keypair.fromPublicKey(from).verify(digest, sig.signature);
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return fail("invalid_exact_stellar_payload_bad_signature", from);

  // Replay is checked after the signature (a forged envelope carrying a spent nonce is a bad signature,
  // not a replay) but before the expiry window: a consumed entry is spent whatever its ledger, and the
  // claimant that spent it must be able to read its outcome back (same claim key) even after the
  // entry's validity has ended. Nothing below this line is reached for a consumed entry.
  const nonce = creds.nonce.toString();
  let consumed: boolean;
  try {
    consumed = ctx.nonceStore.isConsumed(requirements.network, from, nonce);
  } catch (err) {
    return fail("nonce_store_unavailable", from, (err as Error).message);
  }
  if (consumed) return { ok: false, reason: "invalid_exact_stellar_payload_nonce_reused", payer: from, nonce };

  if (expirationLedger <= ctx.currentLedger) {
    return fail("invalid_exact_stellar_signature_expired", from);
  }
  const maxLedger =
    ctx.currentLedger + Math.ceil(requirements.maxTimeoutSeconds / ctx.estimatedLedgerSeconds);
  if (expirationLedger > maxLedger + SIGNATURE_EXPIRATION_LEDGER_TOLERANCE) {
    return fail("invalid_exact_stellar_signature_expiration_too_far", from);
  }
  if (isT2 && contractExpiryLedger !== undefined) {
    if (contractExpiryLedger < ctx.currentLedger) {
      return fail("invalid_exact_stellar_signature_expired", from);
    }
    if (contractExpiryLedger > maxLedger + SIGNATURE_EXPIRATION_LEDGER_TOLERANCE) {
      return fail("invalid_exact_stellar_signature_expiration_too_far", from);
    }
  }

  return {
    ok: true,
    mode: isT2 ? "t2" : "t1",
    payer: from,
    nonce,
    ...(quoteNonce ? { quoteNonce } : {}),
    expirationLedger,
    transaction,
    invokeOp,
    authEntry: payerEntry,
  };
}
