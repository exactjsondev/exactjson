export const SERVICE_NAME = "ExactJSON" as const;
export const SERVICE_VERSION = "2.0.3" as const;
export const USER_AGENT =
  "ExactJSON/2.0 (+https://exactjson.com; mailto:hello@exactjson.com)" as const;
export const DISCLAIMER =
  "Informational metadata only; not financial, legal, tax, medical, or operational safety advice." as const;

export const MAX_ROUTE_DESCRIPTION_LENGTH = 480;
export const MAX_BAZAAR_DESCRIPTION_LENGTH = 500;
export const MAX_MCP_TOOL_DESCRIPTION_LENGTH = 700;
export const MAX_MCP_TOOLS_PER_PACK = 15;

export const PACK_IDS = ["markets", "security", "world", "commerce", "research"] as const;
export type PackId = (typeof PACK_IDS)[number];
export type McpPackSelector = PackId | "all";

export interface EndpointSubgroup {
  id: string;
  title: string;
  subtitle: string;
  ids: readonly EndpointId[];
}

export interface PackDefinition {
  id: PackId;
  title: string;
  subtitle: string;
  shortDescription: string;
  mcpPath: `/mcp/${PackId}`;
  disclaimer: string;
  workflows: readonly string[];
  subgroups?: readonly EndpointSubgroup[];
}

export type EndpointId =
  | "perps_snapshot"
  | "perps_screener"
  | "execution_quote_check"
  | "macro_liquidity"
  | "oss_package_audit"
  | "net_domain_trust"
  | "sec_cve_triage"
  | "oss_runtime_eol"
  | "ai_model_audit"
  | "aviation_airport_delays"
  | "maritime_port_conditions"
  | "space_weather_gnss"
  | "geo_hazard_brief"
  | "travel_destination_brief"
  | "solar_site_window"
  | "energy_grid_carbon"
  | "commerce_vat_verify"
  | "entity_company_verify"
  | "consumer_safety_recall"
  | "gov_regulatory_pulse"
  | "macro_country_risk"
  | "science_citation_verify"
  | "chem_hazard_profile"
  | "bio_drug_trial_brief";

export type EndpointPath =
  | "/v1/perps/snapshot"
  | "/v1/perps/screener"
  | "/v1/execution/quote-check"
  | "/v1/macro/liquidity"
  | "/v1/oss/package-audit"
  | "/v1/net/domain-trust"
  | "/v1/sec/cve-triage"
  | "/v1/oss/runtime-eol"
  | "/v1/ai/model-audit"
  | "/v1/aviation/airport-delays"
  | "/v1/maritime/port-conditions"
  | "/v1/space/weather-gnss"
  | "/v1/geo/hazard-brief"
  | "/v1/travel/destination-brief"
  | "/v1/solar/site-window"
  | "/v1/energy/grid-carbon"
  | "/v1/commerce/vat-verify"
  | "/v1/entity/company-verify"
  | "/v1/consumer/safety-recall"
  | "/v1/gov/regulatory-pulse"
  | "/v1/macro/country-risk"
  | "/v1/science/citation-verify"
  | "/v1/chem/hazard-profile"
  | "/v1/bio/drug-trial-brief";

export interface EndpointParamSchema {
  type: "string";
  mcpType?: "integer" | "number" | "boolean";
  description: string;
  pattern?: string;
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  example?: string;
}

export interface EndpointInputSchema {
  type: "object";
  properties: Readonly<Record<string, EndpointParamSchema>>;
  required?: readonly string[];
}

export interface EndpointCatalogEntry {
  id: EndpointId;
  pack: PackId;
  method: "GET";
  path: EndpointPath;
  routeKey: `GET ${EndpointPath}`;
  summary: string;
  description: string;
  tags: readonly string[];
  priceAmount: string;
  priceFormatted: string;
  priceUsd: number;
  queryParamName: string;
  queryParamDescription: string;
  queryParamExample: string;
  exampleQueryParams: Record<string, string>;
  inputSchema: EndpointInputSchema;
  outputExample: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export function buildMetadataOutputSchema(
  extraProperties: Record<string, Record<string, unknown>> = {},
  extraRequired: readonly string[] = [],
): Record<string, unknown> {
  return {
    type: "object",
    description: "Source provenance, fetch timestamp, open-data attributions, and scope disclaimer.",
    required: ["fetched_at", "sources", "attributions", "disclaimer", ...extraRequired],
    properties: {
      fetched_at: {
        type: "string",
        description: "UTC ISO-8601 timestamp when ExactJSON assembled the response.",
      },
      sources: {
        type: "array",
        items: { type: "string" },
        description: "Upstream primary-source identifiers queried for this result.",
      },
      attributions: {
        type: "array",
        items: { type: "string" },
        description: "Applicable open-data licenses and mandatory upstream attribution notices.",
      },
      disclaimer: {
        type: "string",
        description: "Informational-use boundary and non-advisory disclaimer for this pack.",
      },
      ...extraProperties,
    },
  };
}

export const PAID_METADATA_OUTPUT_SCHEMA: Record<string, unknown> = buildMetadataOutputSchema();

/**
 * Emits pure standard JSON Schema for HTTP query parameters (OpenAPI 3.1 & x402 Bazaar),
 * stripping internal MCP-only hints such as `mcpType`, `minimum`, and `maximum` on string query params.
 */
export function toHttpInputSchema(inputSchema: EndpointInputSchema): {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required: string[];
} {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const [name, prop] of Object.entries(inputSchema.properties)) {
    const clean: Record<string, unknown> = {
      type: prop.type,
      description: prop.description,
    };
    if (prop.pattern !== undefined) clean.pattern = prop.pattern;
    if (prop.enum !== undefined) clean.enum = [...prop.enum];
    if (prop.minLength !== undefined) clean.minLength = prop.minLength;
    if (prop.maxLength !== undefined) clean.maxLength = prop.maxLength;
    if (prop.example !== undefined) clean.example = prop.example;
    properties[name] = clean;
  }
  return {
    type: "object",
    properties,
    required: [...(inputSchema.required ?? [])],
  };
}
