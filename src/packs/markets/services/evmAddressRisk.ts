import { DISCLAIMER } from "../../../config/catalog/types";
import type { EvmChainConfig } from "../../../types";
import type {
  EvmOnchainAccountData,
  GoPlusAddressSecurityData,
} from "../providers/evmAddressRisk";

export type AddressRiskTier = "LOW" | "MODERATE" | "HIGH" | "CRITICAL";
export type AddressEntityKind =
  | "BURN_OR_SYSTEM_ADDRESS"
  | "EIP_7702_DELEGATED_EOA"
  | "EIP_1167_MINIMAL_PROXY"
  | "SMART_CONTRACT"
  | "EOA_ACTIVE"
  | "EOA_FRESH_ZERO_NONCE"
  | "UNKNOWN_RPC_UNAVAILABLE";

const BURN_OR_SYSTEM_SET = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
  "0x0000000000000000000000000000000000000001",
  "0x0000000000000000000000000000000000000002",
  "0x0000000000000000000000000000000000000003",
  "0x0000000000000000000000000000000000000004",
  "0x0000000000000000000000000000000000000005",
  "0x0000000000000000000000000000000000000006",
  "0x0000000000000000000000000000000000000007",
  "0x0000000000000000000000000000000000000008",
  "0x0000000000000000000000000000000000000009",
]);

// EIP-7702 delegation designator: 0xef0100 + 20-byte target address (23 bytes = 46 hex chars)
const EIP_7702_RE = /^0xef0100([0-9a-f]{40})$/;
// EIP-1167 minimal proxy clone: 0x363d3d373d3d3d363d73 + 20-byte implementation + 5af43d82803e903d91602b57fd5bf3
const EIP_1167_RE = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/;

export function computeEvmAddressRisk(
  address: string,
  chain: EvmChainConfig,
  goplus: GoPlusAddressSecurityData,
  onchain: EvmOnchainAccountData | null,
  nowMs: number,
) {
  const normalized = address.toLowerCase();
  let risk = 0;
  const flags: string[] = [];

  // 1. Severe threat intelligence flags
  if (goplus.sanctioned) {
    risk += 100;
    flags.push("SANCTIONED_ADDRESS");
  }
  if (goplus.stealingAttack) {
    risk += 95;
    flags.push("THEFT_OR_DRAINER_ATTACKER");
  }
  if (goplus.phishingActivities) {
    risk += 95;
    flags.push("PHISHING_ADDRESS");
  }
  if (goplus.cybercrime) {
    risk += 90;
    flags.push("CYBERCRIME_LINKED");
  }
  if (goplus.moneyLaundering) {
    risk += 90;
    flags.push("MONEY_LAUNDERING_LINKED");
  }
  if (goplus.darkwebTransactions) {
    risk += 85;
    flags.push("DARKWEB_TRANSACTIONS");
  }
  if (goplus.financialCrime) {
    risk += 85;
    flags.push("FINANCIAL_CRIME_LINKED");
  }
  if (goplus.blackmailActivities) {
    risk += 85;
    flags.push("BLACKMAIL_OR_EXTORTION");
  }
  if (goplus.honeypotRelatedAddress) {
    risk += 80;
    flags.push("HONEYPOT_DEPLOYER_OR_OPERATOR");
  }
  if (goplus.maliciousContractsCreated > 0) {
    risk += 80;
    flags.push("MALICIOUS_CONTRACT_CREATOR");
  }
  if (goplus.fakeToken) {
    risk += 75;
    flags.push("FAKE_TOKEN_DEPLOYER");
  }
  if (goplus.mixer) {
    risk += 70;
    flags.push("MIXER_INTERACTION_OR_NODE");
  }
  if (goplus.maliciousMiningActivities) {
    risk += 60;
    flags.push("MALICIOUS_MINING_LINKED");
  }
  if (goplus.blacklistDoubt) {
    risk += 45;
    flags.push("SUSPECTED_BLACKLIST_DOUBT");
  }
  if (goplus.fakeStandardInterface) {
    risk += 50;
    flags.push("DECEPTIVE_ERC_INTERFACE");
  }
  if (goplus.reinit) {
    risk += 45;
    flags.push("REINITIALIZABLE_DESTRUCT_PATTERN");
  }
  if (goplus.fakeKyc) {
    risk += 40;
    flags.push("FAKE_KYC_LINKED");
  }
  if (goplus.gasAbuse) {
    risk += 25;
    flags.push("GAS_SIPHON_ABUSE");
  }

  // 2. On-chain account & bytecode classification
  let entityKind: AddressEntityKind;
  let eip7702Delegate: string | null = null;
  let proxyImplementation: string | null = null;

  if (BURN_OR_SYSTEM_SET.has(normalized)) {
    entityKind = "BURN_OR_SYSTEM_ADDRESS";
    risk = Math.max(risk, 35);
    flags.push("BURN_OR_PRECOMPILE_DO_NOT_SEND_FUNDS");
  } else if (onchain === null) {
    entityKind = "UNKNOWN_RPC_UNAVAILABLE";
    // Fail-closed partial visibility floor: never return LOW without bytecode/nonce verification
    risk = Math.max(risk, 25);
    flags.push("ONCHAIN_RPC_UNAVAILABLE");
  } else {
    const m7702 = EIP_7702_RE.exec(onchain.bytecodeHex);
    const m1167 = EIP_1167_RE.exec(onchain.bytecodeHex);

    if (m7702) {
      entityKind = "EIP_7702_DELEGATED_EOA";
      eip7702Delegate = `0x${m7702[1]!}`;
      risk = Math.max(risk, 25);
      flags.push("EIP_7702_CODE_DELEGATION_ACTIVE");
    } else if (m1167) {
      entityKind = "EIP_1167_MINIMAL_PROXY";
      proxyImplementation = `0x${m1167[1]!}`;
    } else if (onchain.bytecodeBytes > 0) {
      entityKind = "SMART_CONTRACT";
    } else if (onchain.transactionCount > 0) {
      entityKind = "EOA_ACTIVE";
    } else {
      entityKind = "EOA_FRESH_ZERO_NONCE";
      risk += 10;
      flags.push("ZERO_NONCE_UNINITIALIZED_ADDRESS");
    }
  }

  const riskScore = Math.max(0, Math.min(100, Math.round(risk)));

  let riskTier: AddressRiskTier;
  if (
    goplus.sanctioned ||
    goplus.stealingAttack ||
    goplus.phishingActivities ||
    riskScore >= 75
  ) {
    riskTier = "CRITICAL";
  } else if (riskScore >= 45) {
    riskTier = "HIGH";
  } else if (riskScore >= 20 || onchain === null) {
    riskTier = "MODERATE";
  } else {
    riskTier = "LOW";
  }

  const safeToInteract =
    riskTier === "LOW" && !BURN_OR_SYSTEM_SET.has(normalized) && onchain !== null;

  const sources = onchain !== null ? ["goplus_address_security", "evm_json_rpc"] : ["goplus_address_security"];

  return {
    address: normalized,
    chain: chain.key,
    chain_id: chain.chainId,
    risk_score: riskScore,
    risk_tier: riskTier,
    safe_to_interact: safeToInteract,
    entity_kind: entityKind,
    flags,
    onchain_account: {
      rpc_status: onchain !== null ? "ok" : "unavailable",
      is_contract:
        onchain !== null
          ? onchain.bytecodeBytes > 0 && entityKind !== "EIP_7702_DELEGATED_EOA"
          : goplus.reportedContractAddress,
      bytecode_bytes: onchain?.bytecodeBytes ?? null,
      outgoing_tx_count: onchain?.transactionCount ?? null,
      eip7702_delegate_address: eip7702Delegate,
      eip1167_implementation_address: proxyImplementation,
    },
    threat_intel: {
      sanctioned: goplus.sanctioned,
      phishing: goplus.phishingActivities,
      theft_or_drainer: goplus.stealingAttack,
      cybercrime: goplus.cybercrime,
      money_laundering: goplus.moneyLaundering,
      mixer: goplus.mixer,
      darkweb: goplus.darkwebTransactions,
      financial_crime: goplus.financialCrime,
      blackmail: goplus.blackmailActivities,
      honeypot_related: goplus.honeypotRelatedAddress,
      fake_token_creator: goplus.fakeToken,
      malicious_contracts_created: goplus.maliciousContractsCreated,
      blacklist_doubt: goplus.blacklistDoubt,
      attribution_sources: [...goplus.dataSources],
    },
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources,
      disclaimer: DISCLAIMER,
    },
  };
}
