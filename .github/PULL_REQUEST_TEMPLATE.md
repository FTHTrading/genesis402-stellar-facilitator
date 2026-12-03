## Summary
<!-- Describe the backend change, architectural scope, and linked issue. -->

## UnyKorn Institutional Governance Checklist
- [ ] **Non-Custodial Rails Only:** No omnibus custody, pooled fund-holding, or unlicensed broker-dealer execution logic.
- [ ] **Integer-Only Financial Math:** All token, fee, cap-table, and settlement math uses deterministic integer arithmetic (`uint256`, `u128`/`i128`, `BigInt`).
- [ ] **Zero Secrets / Zero Mocked Production Data:** No private keys, API tokens, live operator IPs, `.env` files, or fabricated ledger hashes.
- [ ] **Verification:** All unit/contract tests and GitHub Actions CI checks pass locally.
