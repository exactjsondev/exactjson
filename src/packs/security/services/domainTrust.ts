import { getAttributionsForSources } from "../../../config/attributions";
import { SECURITY_DISCLAIMER } from "../../../config/catalog/security";
import type { DomainDnsBundle, DomainRdapInfo } from "../providers/dnsRdap";
import type { ParsedDomain } from "../validation";

const MIN_VALID_EXPIRY_MS = Date.UTC(1990, 0, 1);

export type DomainTrustTier = "HIGH" | "MODERATE" | "LOW" | "CRITICAL";

export function computeDomainTrust(
  parsed: ParsedDomain,
  dns: DomainDnsBundle,
  rdap: DomainRdapInfo,
  nowMs: number
) {
  let risk = 0;
  const flags: string[] = [];

  if (dns.malwareSinkholed) {
    risk += 90;
    flags.push("MALWARE_SINKHOLED_1_1_1_2");
  }
  if (dns.dnssecBogus) {
    risk += 85;
    flags.push("DNSSEC_BOGUS");
  }
  if (!dns.resolvesAOrAaaa) {
    risk += 20;
    flags.push("NO_WEB_A_OR_AAAA_RECORD");
  }

  const isIdnPunycode = parsed.domain.split(".").some((label) => label.startsWith("xn--"));
  if (isIdnPunycode) {
    risk += 10;
    flags.push("IDN_PUNYCODE_HOMOGRAPH_RISK");
  }

  let domainAgeDays: number | null = null;
  if (rdap.registeredAt) {
    const regMs = Date.parse(rdap.registeredAt);
    if (Number.isFinite(regMs) && regMs <= nowMs) {
      domainAgeDays = Math.floor((nowMs - regMs) / 86_400_000);
    }
  }

  let daysUntilExpiry: number | null = null;
  if (rdap.expiresAt) {
    const expMs = Date.parse(rdap.expiresAt);
    if (Number.isFinite(expMs) && expMs >= MIN_VALID_EXPIRY_MS) {
      daysUntilExpiry = Math.floor((expMs - nowMs) / 86_400_000);
    }
  }

  const ageUnverified = !rdap.rdapSupported || domainAgeDays === null;
  if (!rdap.rdapSupported) {
    risk += 15;
    flags.push("RDAP_UNAVAILABLE_FOR_TLD");
  } else if (!rdap.recordFound || domainAgeDays === null) {
    risk += 15;
    flags.push("RDAP_RECORD_NOT_FOUND");
  } else if (domainAgeDays < 14) {
    risk += 45;
    flags.push("NEWLY_REGISTERED_UNDER_14D");
  } else if (domainAgeDays < 30) {
    risk += 35;
    flags.push("NEWLY_REGISTERED_UNDER_30D");
  } else if (domainAgeDays < 90) {
    risk += 20;
    flags.push("YOUNG_DOMAIN_UNDER_90D");
  } else if (domainAgeDays < 365) {
    risk += 8;
  }

  if (daysUntilExpiry !== null && daysUntilExpiry <= 30) {
    risk += 12;
    flags.push("DOMAIN_EXPIRING_UNDER_30D");
  }

  if (rdap.registryHold === true) {
    risk += 45;
    flags.push("RDAP_REGISTRY_HOLD");
  }

  if (!dns.spfPresent) {
    risk += 10;
    flags.push("MISSING_SPF");
  } else {
    if (dns.spfAllQualifier === "+all") {
      risk += 30;
      flags.push("DANGEROUS_SPF_PLUS_ALL");
    } else if (
      dns.spfAllQualifier === "?all" ||
      (dns.spfAllQualifier === null && dns.spfImplicitNeutral)
    ) {
      risk += 8;
      flags.push("NEUTRAL_SPF_POLICY");
    } else if (dns.spfAllQualifier === "~all") {
      risk += 3;
    }
    if (dns.spfRecordCount > 1) {
      risk += 20;
      flags.push("SPF_DUPLICATE_PERMERROR");
    }
    if (dns.spfDirectLookupCount > 10) {
      risk += 15;
      flags.push("SPF_EXCEEDS_10_LOOKUP_LIMIT");
    }
  }

  if (!dns.dmarcPresent) {
    risk += 12;
    flags.push("MISSING_DMARC");
  } else if (dns.dmarcEffectivePolicy === null) {
    risk += 12;
    flags.push("DMARC_INVALID_OR_DUPLICATE");
  } else if (dns.dmarcEffectivePolicy === "none") {
    risk += 6;
    flags.push("DMARC_MONITOR_ONLY");
  } else if (dns.dmarcEffectivePolicy === "quarantine" || dns.dmarcEffectivePolicy === "reject") {
    if (dns.dmarcPct === 0) {
      risk += 10;
      flags.push("DMARC_PCT_ZERO_INEFFECTIVE");
    } else if (dns.dmarcPct !== null && dns.dmarcPct >= 1 && dns.dmarcPct < 100) {
      risk += 4;
      flags.push("DMARC_PARTIAL_ENFORCEMENT");
    }
  }

  if (dns.caa.present && !dns.caa.restrictsIssuance) {
    risk += 4;
    flags.push("CAA_DOES_NOT_RESTRICT_ISSUANCE");
  }
  if (dns.daneTlsa.present && !dns.daneTlsa.dnssecBacked) {
    risk += 10;
    flags.push("DANE_TLSA_WITHOUT_DNSSEC");
  }

  const riskScore = Math.max(0, Math.min(100, Math.round(risk)));

  let trustTier: DomainTrustTier;
  if (dns.malwareSinkholed || dns.dnssecBogus || riskScore >= 70) {
    trustTier = "CRITICAL";
  } else if (riskScore >= 40) {
    trustTier = "LOW";
  } else if (riskScore >= 15 || ageUnverified) {
    trustTier = "MODERATE";
  } else {
    trustTier = "HIGH";
  }

  const sources = rdap.rdapSupported
    ? ["cloudflare_doh", "cloudflare_security_doh", "iana_rdap"]
    : ["cloudflare_doh", "cloudflare_security_doh"];

  return {
    domain: parsed.domain,
    registrable_domain: parsed.registrableDomain,
    tld: parsed.tld,
    risk_score: riskScore,
    trust_tier: trustTier,
    flags,
    security: {
      malware_sinkholed: dns.malwareSinkholed,
      dnssec_validated: dns.dnssecValidated,
      resolves_a_or_aaaa: dns.resolvesAOrAaaa,
      has_mx: dns.hasMx,
      spf_present: dns.spfPresent,
      spf_record_count: dns.spfRecordCount,
      spf_permerror: dns.spfPermerror,
      spf_direct_lookup_count: dns.spfDirectLookupCount,
      spf_all_qualifier: dns.spfAllQualifier,
      dmarc_present: dns.dmarcPresent,
      dmarc_policy: dns.dmarcPolicy,
      dmarc_subdomain_policy: dns.dmarcSubdomainPolicy,
      dmarc_effective_policy: dns.dmarcEffectivePolicy,
      dmarc_pct: dns.dmarcPct,
      dmarc_inherited_from_org_domain: dns.dmarcInheritedFromOrgDomain,
      dmarc_enforced: dns.dmarcEnforced,
      is_idn_punycode: isIdnPunycode,
    },
    transport_tls: {
      ipv6_supported: dns.aaaaRecordCount > 0,
      caa: {
        present: dns.caa.present,
        inherited_from_registrable_domain: dns.caa.inheritedFromRegistrableDomain,
        restricts_issuance: dns.caa.restrictsIssuance,
        restricts_wildcard_only: dns.caa.restrictsWildcardOnly,
        blocks_all_issuance: dns.caa.blocksAllIssuance,
        wildcard_issuance_blocked: dns.caa.wildcardIssuanceBlocked,
        critical_flag: dns.caa.criticalFlagPresent,
        authorized_cas: dns.caa.authorizedCas,
        wildcard_cas: dns.caa.wildcardCas,
        has_iodef_reporting: dns.caa.hasIodefReporting,
      },
      https_svcb: {
        present: dns.httpsSvcb.present,
        http3_h3_advertised: dns.httpsSvcb.http3Supported,
        http2_h2_advertised: dns.httpsSvcb.http2Supported,
        ech_advertised: dns.httpsSvcb.echAdvertised,
      },
      dane_tlsa: {
        present: dns.daneTlsa.present,
        record_count: dns.daneTlsa.recordCount,
        dnssec_backed: dns.daneTlsa.dnssecBacked,
        effective: dns.daneTlsa.effective,
      },
    },
    registration: {
      rdap_supported: rdap.rdapSupported,
      registered_at: rdap.registeredAt,
      expires_at: rdap.expiresAt,
      domain_age_days: domainAgeDays,
      days_until_expiry: daysUntilExpiry,
      registrar: rdap.registrar,
      transfer_locked: rdap.transferLocked,
      registry_hold: rdap.registryHold ?? null,
    },
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources,
      attributions: getAttributionsForSources(sources),
      disclaimer: SECURITY_DISCLAIMER,
    },
  };
}
