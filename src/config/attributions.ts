export interface UpstreamAttributionEntry {
  readonly id: string;
  readonly provider: string;
  readonly license: string;
  readonly licenseUrl: string;
  readonly sourceUrl: string;
  readonly notice: string;
  readonly packs: readonly ("markets" | "security" | "world" | "commerce" | "research")[];
  readonly sourceIds: readonly string[];
}

/**
 * Single source of truth for legally required third-party data attributions,
 * open-data licenses, and mandatory non-endorsement notices across all 24 live endpoints.
 */
export const UPSTREAM_ATTRIBUTIONS: readonly UpstreamAttributionEntry[] = [
  {
    id: "hyperliquid",
    provider: "Hyperliquid Public Info API",
    license: "Public on-chain / exchange state",
    licenseUrl: "https://app.hyperliquid.xyz/terms",
    sourceUrl: "https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint",
    notice:
      "Market data sourced from Hyperliquid public /info state; ExactJSON is independent and not affiliated with or endorsed by Hyperliquid.",
    packs: ["markets"],
    sourceIds: ["hyperliquid"],
  },
  {
    id: "us_treasury",
    provider: "U.S. Department of the Treasury — Fiscal Data",
    license: "US Public Domain (17 U.S.C. § 105)",
    licenseUrl: "https://fiscaldata.treasury.gov/about-us/",
    sourceUrl: "https://fiscaldata.treasury.gov",
    notice:
      "Data sourced from U.S. Treasury Fiscal Data (public domain); not endorsed by the U.S. Department of the Treasury.",
    packs: ["markets"],
    sourceIds: ["treasury_debt", "treasury_tga"],
  },
  {
    id: "ny_fed",
    provider: "Federal Reserve Bank of New York (EFFR, SOFR, ON RRP)",
    license: "New York Fed Terms of Use",
    licenseUrl: "https://www.newyorkfed.org/privacy/termsofuse",
    sourceUrl: "https://www.newyorkfed.org/markets/reference-rates",
    notice:
      "EFFR, SOFR, and ON RRP reference rate data from the Federal Reserve Bank of New York (https://www.newyorkfed.org/markets/reference-rates) are subject to the New York Fed Terms of Use (https://www.newyorkfed.org/privacy/termsofuse); the New York Fed has no responsibility or liability for this product and does not endorse or affiliate with ExactJSON. SOFR is published by the New York Fed using data licensed from DTCC Solutions LLC, an affiliate of The Depository Trust & Clearing Corporation; DTCC Solutions LLC and its affiliates make no warranties and accept no liability regarding SOFR or derived metrics.",
    packs: ["markets"],
    sourceIds: ["nyfed_rrp", "nyfed_sofr", "nyfed_effr"],
  },
  {
    id: "deps_dev",
    provider: "Google Open Source Insights (deps.dev)",
    license: "CC BY 4.0 / Google APIs Terms of Service",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    sourceUrl: "https://docs.deps.dev/api/v3/",
    notice:
      "Dependency and OpenSSF Scorecard metadata includes data from deps.dev (Google Open Source Insights, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/); derived scores computed by ExactJSON.",
    packs: ["security"],
    sourceIds: ["deps_dev"],
  },
  {
    id: "osv_dev",
    provider: "OSV.dev (Open Source Vulnerabilities)",
    license: "CC BY 4.0 / Upstream Advisory Licenses",
    licenseUrl: "https://github.com/google/osv.dev/blob/master/docs/data.md",
    sourceUrl: "https://osv.dev",
    notice:
      "Vulnerability identifiers, CVSS scores, and fixed versions sourced via OSV.dev (https://osv.dev, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/; includes upstream GHSA/PyPA advisories under CC BY 4.0 and RustSec under CC0 1.0).",
    packs: ["security"],
    sourceIds: ["osv", "osv_dev"],
  },
  {
    id: "package_registries",
    provider: "npm, PyPI & crates.io Public Registries",
    license: "Public Registry Metadata",
    licenseUrl: "https://policies.python.org/pypi.org/Terms-of-Service/",
    sourceUrl: "https://registry.npmjs.org",
    notice:
      "Package release metadata sourced from npm, PyPI, and crates.io public registries; not affiliated with or endorsed by those registries.",
    packs: ["security"],
    sourceIds: ["npm_registry", "pypi", "pypi_json", "crates_io"],
  },
  {
    id: "cisa_kev",
    provider: "CISA Known Exploited Vulnerabilities (KEV)",
    license: "CC0 1.0 / US Public Domain",
    licenseUrl: "https://github.com/cisagov/kev-data/blob/develop/LICENSE",
    sourceUrl: "https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
    notice: "CISA Known Exploited Vulnerabilities (KEV) Catalog (CC0 1.0 / public domain).",
    packs: ["security"],
    sourceIds: ["cisa_kev"],
  },
  {
    id: "first_epss",
    provider: "FIRST.org Exploit Prediction Scoring System (EPSS)",
    license: "FIRST.org EPSS Open Data",
    licenseUrl: "https://www.first.org/about/policies/terms",
    sourceUrl: "https://api.first.org/data/v1/epss",
    notice:
      "EPSS scores from FIRST.org (Copyright FIRST.org, https://www.first.org/epss/; subject to FIRST.org Terms at https://www.first.org/about/policies/terms for cybersecurity, vulnerability-disclosure, and incident-response use).",
    packs: ["security"],
    sourceIds: ["first_epss"],
  },
  {
    id: "mitre_cve",
    provider: "MITRE CVE Program (CVE Services API)",
    license: "MITRE CVE Terms of Use",
    licenseUrl: "https://www.cve.org/Legal/TermsOfUse",
    sourceUrl: "https://www.cve.org",
    notice:
      "CVE® record data Copyright © 1999-2026, The MITRE Corporation, provided 'AS IS' without warranty under the MITRE CVE Terms of Use (https://www.cve.org/Legal/TermsOfUse).",
    packs: ["security"],
    sourceIds: ["mitre_cve"],
  },
  {
    id: "cloudflare_doh",
    provider: "Cloudflare 1.1.1.1 & 1.1.1.2 DNS-over-HTTPS",
    license: "Cloudflare Public DNS Resolver Terms",
    licenseUrl: "https://developers.cloudflare.com/1.1.1.1/terms-of-use/",
    sourceUrl: "https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/",
    notice:
      "DNS records and 1.1.1.2 malware-sinkhole status queried via Cloudflare Public DNS-over-HTTPS; not endorsed by Cloudflare.",
    packs: ["security"],
    sourceIds: ["cloudflare_doh", "cloudflare_security_doh"],
  },
  {
    id: "iana_rdap",
    provider: "IANA RDAP Bootstrap & Public TLD RDAP",
    license: "IANA CC0 1.0 / Registry RDAP Notices",
    licenseUrl: "https://www.iana.org/help/licensing-terms",
    sourceUrl: "https://data.iana.org/rdap/dns.json",
    notice:
      "RDAP bootstrap from IANA (CC0 1.0) and per-domain registration dates from authoritative TLD RDAP servers.",
    packs: ["security"],
    sourceIds: ["iana_rdap"],
  },
  {
    id: "endoflife_date",
    provider: "endoflife.date",
    license: "MIT License",
    licenseUrl: "https://github.com/endoflife-date/endoflife.date/blob/master/LICENSE",
    sourceUrl: "https://endoflife.date",
    notice:
      "Runtime lifecycle dates sourced from endoflife.date (MIT License, https://github.com/endoflife-date/endoflife.date/blob/master/LICENSE, provided 'AS IS' without warranty).",
    packs: ["security"],
    sourceIds: ["endoflife_date"],
  },
  {
    id: "huggingface",
    provider: "Hugging Face Hub Metadata API",
    license: "Hugging Face Terms of Service (per-model licenses apply)",
    licenseUrl: "https://huggingface.co/terms-of-service",
    sourceUrl: "https://huggingface.co",
    notice:
      "Repository metadata sourced from Hugging Face Hub API; individual model weights remain governed by each model repository's own license.",
    packs: ["security"],
    sourceIds: ["huggingface_hub"],
  },
  {
    id: "noaa_faa",
    provider: "NOAA (AWC, SWPC, CO-OPS, NDBC) & U.S. FAA NAS",
    license: "US Public Domain (17 U.S.C. § 105)",
    licenseUrl: "https://www.weather.gov/disclaimer",
    sourceUrl: "https://aviationweather.gov",
    notice:
      "Aviation, marine, and space-weather observations sourced from NOAA and U.S. FAA (public domain); not endorsed by NOAA or the FAA and never for sole navigation or life-safety use.",
    packs: ["world"],
    sourceIds: [
      "noaa_awc_metar",
      "noaa_awc_taf",
      "noaa_awc_isigmet",
      "faa_nas",
      "noaa_swpc",
      "noaa_swpc_10cm",
      "noaa_coops_tides",
      "noaa_ndbc_buoy",
    ],
  },
  {
    id: "met_norway",
    provider: "Norwegian Meteorological Institute (MET Norway)",
    license: "CC BY 4.0 / NLOD 2.0",
    licenseUrl: "https://api.met.no/doc/License",
    sourceUrl: "https://api.met.no",
    notice:
      "Data from MET Norway (https://api.met.no, licensed under CC BY 4.0, https://creativecommons.org/licenses/by/4.0/). Derived weather and marine metrics are computed by ExactJSON; MET Norway is not responsible for derived products.",
    packs: ["world"],
    sourceIds: ["met_norway", "met_norway_locationforecast", "met_norway_oceanforecast"],
  },
  {
    id: "pacioos_ww3",
    provider: "PacIOOS / University of Hawaii (NOAA WaveWatch III ERDDAP)",
    license: "Free Redistribution (Non-Legal Use)",
    licenseUrl: "https://www.pacioos.hawaii.edu/metadata/ww3_global.html",
    sourceUrl: "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ww3_global.html",
    notice:
      "Global wave model data distributed by PacIOOS (University of Hawaii / NOAA WaveWatch III); University of Hawaii / PacIOOS / NOAA / State of Hawaii / U.S. Government provide these data 'as is' without warranty and assume no liability; provided free for informational use and not intended for legal or navigation use.",
    packs: ["world"],
    sourceIds: ["noaa_ww3_pacioos", "noaa_ww3_global"],
  },
  {
    id: "gdacs",
    provider: "Global Disaster Alert and Coordination System (UN / EC-JRC GDACS)",
    license: "CC BY 4.0 / EC Decision 2011/833/EU",
    licenseUrl: "https://www.gdacs.org/About/termofuse.aspx",
    sourceUrl: "https://www.gdacs.org",
    notice:
      "Source: Global Disaster Alert and Coordination System, GDACS (https://www.gdacs.org, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/). Automated disaster notices must be confirmed with official agencies before acting.",
    packs: ["world"],
    sourceIds: ["gdacs"],
  },
  {
    id: "usgs_nasa_epa",
    provider: "USGS, NASA (EONET & POWER), & U.S. EPA TRI",
    license: "CC0 1.0 / US Public Domain (17 U.S.C. § 105)",
    licenseUrl: "https://www.usgs.gov/data-management/data-licensing",
    sourceUrl: "https://power.larc.nasa.gov",
    notice:
      "Seismic, earth-observation, solar climatology, and toxic-release data sourced from USGS, NASA (EONET & POWER Project), and U.S. EPA TRI (public domain / CC0 1.0); not endorsed by these agencies.",
    packs: ["world"],
    sourceIds: ["usgs_seismic", "nasa_eonet", "nasa_power", "epa_tri", "us_epa_tri"],
  },
  {
    id: "us_census",
    provider: "U.S. Census Bureau Geocoding Services",
    license: "U.S. Census Bureau Data API Terms of Service",
    licenseUrl: "https://www.census.gov/data/developers/about/terms-of-service.html",
    sourceUrl: "https://geocoding.geo.census.gov",
    notice:
      "This product uses the Census Bureau Data API but is not endorsed or certified by the Census Bureau.",
    packs: ["world"],
    sourceIds: ["us_census_geocoder"],
  },
  {
    id: "govuk_fcdo",
    provider: "GOV.UK Foreign, Commonwealth & Development Office (FCDO)",
    license: "Open Government Licence v3.0",
    licenseUrl: "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
    sourceUrl: "https://www.gov.uk/foreign-travel-advice",
    notice:
      "Contains public sector information licensed under the Open Government Licence v3.0 (https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/).",
    packs: ["world"],
    sourceIds: ["govuk_fcdo"],
  },
  {
    id: "fraunhofer_energy_charts",
    provider: "Fraunhofer ISE Energy-Charts (/signal)",
    license: "CC BY 4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    sourceUrl: "https://api.energy-charts.info/",
    notice:
      "European grid renewable share data from Fraunhofer ISE Energy-Charts (https://energy-charts.info, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/); window comparisons computed by ExactJSON.",
    packs: ["world"],
    sourceIds: ["fraunhofer_energy_charts"],
  },
  {
    id: "eu_vies",
    provider: "European Commission VIES VAT Number Validation",
    license: "EC Decision 2011/833/EU (CC BY 4.0)",
    licenseUrl: "https://ec.europa.eu/taxation_customs/vies/",
    sourceUrl: "https://ec.europa.eu/taxation_customs/vies/",
    notice:
      "VAT registration lookup via European Commission VIES; Member State national administrations own and maintain underlying VAT records and the European Commission accepts no liability.",
    packs: ["commerce"],
    sourceIds: ["eu_vies"],
  },
  {
    id: "gleif_wikidata_sec_usaspending",
    provider: "GLEIF LEI, Wikidata, U.S. SEC EDGAR & USAspending",
    license: "CC0 1.0 / US Public Domain",
    licenseUrl: "https://www.gleif.org/en/meta/lei-data-terms-of-use",
    sourceUrl: "https://api.gleif.org",
    notice:
      "Entity records sourced from GLEIF (CC0 1.0), Wikidata (CC0 1.0), U.S. SEC EDGAR, and USAspending.gov (public domain); not endorsed by these organizations.",
    packs: ["commerce"],
    sourceIds: ["gleif_bic_registry", "gleif", "gleif_lei", "wikidata", "sec_edgar", "usaspending"],
  },
  {
    id: "cpsc_openfda_fedreg",
    provider: "U.S. CPSC, openFDA & U.S. Federal Register",
    license: "US Public Domain / CC0 1.0 (excludes GMDN®)",
    licenseUrl: "https://open.fda.gov/license/",
    sourceUrl: "https://www.federalregister.gov",
    notice:
      "U.S. recall and rulemaking records sourced from U.S. CPSC, openFDA (https://open.fda.gov, CC0 1.0, excluding GMDN®), and U.S. Federal Register (public domain); not endorsed by U.S. federal agencies.",
    packs: ["commerce"],
    sourceIds: [
      "us_cpsc",
      "us_cpsc_recalls",
      "openfda_food",
      "openfda_food_enforcement",
      "openfda_drug",
      "openfda_drug_enforcement",
      "openfda_device",
      "openfda_device_enforcement",
      "us_federal_register",
    ],
  },
  {
    id: "world_bank",
    provider: "The World Bank (WDI & Worldwide Governance Indicators)",
    license: "CC BY 4.0 + World Bank Dataset Terms of Use",
    licenseUrl: "https://www.worldbank.org/ext/en/legal/terms-conditions/datasets",
    sourceUrl: "https://data.worldbank.org",
    notice:
      "The World Bank: World Development Indicators (WDI) & Worldwide Governance Indicators (WGI) (https://data.worldbank.org, licensed under CC BY 4.0, https://creativecommons.org/licenses/by/4.0/). Downstream use is subject to the World Bank Dataset Terms (https://www.worldbank.org/ext/en/legal/terms-conditions/datasets); derived scores are computed by ExactJSON and are not endorsed by The World Bank.",
    packs: ["commerce"],
    sourceIds: ["world_bank_wdi", "world_bank_wgi", "worldbank_wdi", "worldbank_wgi"],
  },
  {
    id: "crossref_datacite",
    provider: "Crossref Polite Pool, Retraction Watch & DataCite",
    license: "Public Facts / CC0 1.0 (excludes publisher abstracts)",
    licenseUrl: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/rest-api-metadata-license-information/",
    sourceUrl: "https://api.crossref.org",
    notice:
      "Bibliographic metadata and retraction flags sourced from Crossref, Retraction Watch (CC0), and DataCite (CC0 1.0); publisher abstracts are excluded.",
    packs: ["research"],
    sourceIds: ["crossref", "datacite", "retraction_watch"],
  },
  {
    id: "nih_pubchem_echa",
    provider: "NIH PubChem & European Chemicals Agency (ECHA GHS)",
    license: "US Public Domain (PubChem) + ECHA Legal Notice",
    licenseUrl: "https://chem.echa.europa.eu/legal-notice",
    sourceUrl: "https://pubchem.ncbi.nlm.nih.gov",
    notice:
      "Compound properties and CAS Registry Numbers sourced via NIH PubChem (public domain). GHS hazard classifications — Source: European Chemicals Agency, https://chem.echa.europa.eu (ECHA accepts no responsibility and/or liability for any use of this information; informational metadata only — always consult the official Safety Data Sheet).",
    packs: ["research"],
    sourceIds: ["nih_pubchem_pug", "nih_pubchem_ghs"],
  },
  {
    id: "clinicaltrials_rxnav",
    provider: "ClinicalTrials.gov v2 & U.S. National Library of Medicine (RxNav / RxNorm / MED-RT)",
    license: "ClinicalTrials.gov Terms & NLM Public Domain (excludes WHO ATC & SNOMED CT)",
    licenseUrl: "https://clinicaltrials.gov/about-site/terms-conditions",
    sourceUrl: "https://clinicaltrials.gov",
    notice:
      "Clinical study metadata from ClinicalTrials.gov (https://clinicaltrials.gov; filtered/summarized by ExactJSON — consult ClinicalTrials.gov for complete, current records). This product uses publicly available data from the U.S. National Library of Medicine (NLM), National Institutes of Health, Department of Health and Human Services; NLM is not responsible for the product and does not endorse or recommend this or any other product (RxNav Terms: https://lhncbc.nlm.nih.gov/RxNav/TermsofService.html).",
    packs: ["research"],
    sourceIds: ["clinicaltrials_gov_v2", "nih_rxnav"],
  },
];

const ATTRIBUTION_BY_SOURCE_ID: ReadonlyMap<string, UpstreamAttributionEntry> = new Map(
  UPSTREAM_ATTRIBUTIONS.flatMap((entry) => entry.sourceIds.map((sid) => [sid, entry] as const)),
);

/**
 * Resolves deduplicated mandatory attribution notices for an endpoint's active `sources` array.
 */
export function getAttributionsForSources(sources: readonly string[]): string[] {
  const seenIds = new Set<string>();
  const notices: string[] = [];
  for (const sourceId of sources) {
    const match = ATTRIBUTION_BY_SOURCE_ID.get(sourceId);
    if (match && !seenIds.has(match.id)) {
      seenIds.add(match.id);
      notices.push(match.notice);
    }
  }
  return notices;
}
