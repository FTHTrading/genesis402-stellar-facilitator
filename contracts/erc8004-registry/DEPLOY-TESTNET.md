# Soroban ERC-8004 Identity Registry — Stellar Testnet Deployment Receipt

- **Network:** `stellar:testnet` (`Test SDF Network ; September 2015`)
- **Contract ID:** `CDZOL6TCM6IP3W7HKAGA4RMKQEKSTHIZL6LVNLJERRBD5WQTXLBOXEML`
- **Explorer:** https://stellar.expert/explorer/testnet/contract/CDZOL6TCM6IP3W7HKAGA4RMKQEKSTHIZL6LVNLJERRBD5WQTXLBOXEML
- **Wasm Hash (`sha256`):** `ed9d85c8aeabfa430d6b8ff9fa397fbab4833ecc7f0ce563d62c8db47c4860c6` (`6,336 bytes` optimized)
- **Batch Mint Tx (28 Agents, IDs 1–28):** https://stellar.expert/explorer/testnet/tx/3a8e8d8863f4c9e08f0634478db5b6e0fc02beb76f858217dab63e2265ddf414
- **Ledger:** `6040385`
- **Owner (Testnet Deployer):** `GBYZX6GT3SVYQEX3G7LDU3B7BEKZHH4GHJANDRIUN47VPRCNN5SDJ2KE`
- **Verified Live Read-Back:** `total_supply() == 28`, `token_uri(1) == "https://twin.unykorn.org/.well-known/agent-registration.json"`

## Mainnet Cutover (KEVAN HOLD RULE — Staged Command)
Once you give explicit `APPROVE` for Stellar Mainnet (`pubnet`, using `GCOMBJJ6KDFZJB4DT24HB6ROBISHB3IUXQ2PRFJYNN7EYH6TZZ5M6SQR` with `20.0058895 XLM`):

```powershell
# 1. Deploy compiled WASM to Stellar Mainnet (requires your local pubnet signer alias)
stellar contract deploy --wasm C:\cargo-target-burnzy\wasm32v1-none\release\erc8004_registry.wasm --source <YOUR_MAINNET_KEY_ALIAS> --network mainnet

# 2. Batch-mint all 28 agents in 1 atomic Soroban transaction
stellar contract invoke --id <MAINNET_CONTRACT_ID> --source <YOUR_MAINNET_KEY_ALIAS> --network mainnet -- batch_register --owner GCOMBJJ6KDFZJB4DT24HB6ROBISHB3IUXQ2PRFJYNN7EYH6TZZ5M6SQR --agent_uris-file-path C:\Users\Kevan\genesis402-stellar-facilitator\contracts\erc8004-registry\fleet-uris.json
```
