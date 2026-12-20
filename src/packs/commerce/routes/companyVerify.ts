import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings, CacheStatus } from "../../../types";
import {
  type SlimSecEdgarProfile,
  type UsaSpendingBrief,
  type WikidataCorporateMeta,
  fetchSecEdgarSubmissions,
  fetchUsaSpendingAwards,
  fetchWikidataCorporateMeta,
} from "../providers/companyFeeds";
import {
  type SlimGleifEntity,
  fetchGleifByFilter,
  fetchGleifByLei,
  fetchGleifParent,
} from "../providers/viesAndGleif";
import {
  bicMatchesGleifEntity,
  computeCompanyVerify,
  corporateNamesAlign,
  getGleifCountries,
  inferWikidataCountry,
  secProfileAlignsWithGleif,
  shouldAcceptWikidataForGleif,
} from "../services/companyVerify";
import { parseCompanyVerifyInput } from "../validation";

export interface CompanyVerifyDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createCompanyVerifyHandler(deps: CompanyVerifyDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const parsed = parseCompanyVerifyInput({
      query: c.req.query("query"),
      lei: c.req.query("lei"),
      cik: c.req.query("cik"),
      bic: c.req.query("bic"),
      isin: c.req.query("isin"),
      country: c.req.query("country"),
    });

    if (!parsed.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_COMPANY_QUERY");
      return c.json({ error: "INVALID_COMPANY_QUERY", message: parsed.error }, 400);
    }

    const input = parsed.value;
    const targetLabel =
      input.lei ?? input.cik ?? input.bic ?? input.isin ?? input.query?.slice(0, 40) ?? "entity";
    const telemetryTarget =
      input.lei ??
      (input.cik ? `cik:${input.cik}` : input.bic ?? input.isin ?? "entity:query");
    c.set("query_target", telemetryTarget);
    const waitUntil = createWaitUntil(c);

    try {
      const hits: boolean[] = [];
      let partialEnrichment = false;
      let identifierMismatch = false;
      let wikidataError: unknown = null;

      const hasExactGleifId = Boolean(input.lei || input.bic || input.isin);
      const userNameQuery =
        input.query &&
        input.query.toUpperCase() !== input.lei &&
        input.query.toUpperCase() !== input.bic &&
        input.query.toUpperCase() !== input.isin
          ? input.query
          : null;

      // Stage 1: Primary GLEIF resolution + explicit CIK SEC lookup + optional name-only Wikidata lookup
      const gleifPrimaryPromise: Promise<{ entity: SlimGleifEntity | null; cacheHit: boolean }> =
        input.lei
          ? fetchGleifByLei(input.lei, cache, fetchImpl, waitUntil)
          : input.bic
            ? fetchGleifByFilter("bic", input.bic, input.country, cache, fetchImpl, waitUntil)
            : input.isin
              ? fetchGleifByFilter("isin", input.isin, input.country, cache, fetchImpl, waitUntil)
              : userNameQuery
                ? fetchGleifByFilter(
                    "legalName",
                    userNameQuery,
                    input.country,
                    cache,
                    fetchImpl,
                    waitUntil
                  )
                : Promise.resolve({ entity: null, cacheHit: true });

      const gleifIsinCheckPromise: Promise<{
        entity: SlimGleifEntity | null;
        cacheHit: boolean;
      } | null> =
        (input.lei || input.bic) && input.isin
          ? fetchGleifByFilter("isin", input.isin, input.country, cache, fetchImpl, waitUntil, 0)
          : Promise.resolve(null);

      const secDirectPromise: Promise<{ data: SlimSecEdgarProfile | null; cacheHit: boolean } | null> =
        input.cik
          ? fetchSecEdgarSubmissions(input.cik, cache, fetchImpl, waitUntil)
          : Promise.resolve(null);

      // Do not run free-text Wikidata search on untrusted query text when an exact registry identifier was provided
      const wikidataSearchTerm = hasExactGleifId ? null : userNameQuery;
      const wikidataPromise: Promise<{ data: WikidataCorporateMeta | null; cacheHit: boolean } | null> =
        wikidataSearchTerm
          ? fetchWikidataCorporateMeta(wikidataSearchTerm, cache, fetchImpl, waitUntil).catch(
              (err) => {
                wikidataError = err;
                partialEnrichment = true;
                return null;
              }
            )
          : Promise.resolve(null);

      const [gleifRes, gleifIsinRes, secDirectRes, wikidataInitialRes] = await Promise.all([
        gleifPrimaryPromise,
        gleifIsinCheckPromise,
        secDirectPromise,
        wikidataPromise,
      ]);

      hits.push(gleifRes.cacheHit);
      if (gleifIsinRes) hits.push(gleifIsinRes.cacheHit);
      if (secDirectRes) hits.push(secDirectRes.cacheHit);
      if (wikidataInitialRes) hits.push(wikidataInitialRes.cacheHit);

      let gleifEntity = gleifRes.entity;
      let secProfile = secDirectRes?.data ?? null;
      let wikidataMeta = wikidataInitialRes?.data ?? null;

      // Cross-link GLEIF only when no exact GLEIF identifier (LEI/BIC/ISIN) was supplied
      if (!gleifEntity && !hasExactGleifId && wikidataMeta?.lei) {
        const wdCountry = inferWikidataCountry(wikidataMeta);
        if (!input.country || !wdCountry || wdCountry === input.country) {
          const byWdLei = await fetchGleifByLei(wikidataMeta.lei, cache, fetchImpl, waitUntil, 0);
          hits.push(byWdLei.cacheHit);
          const candidate = byWdLei.entity;
          if (candidate) {
            const candidateCountries = getGleifCountries(candidate);
            if (
              !input.country ||
              candidateCountries.size === 0 ||
              candidateCountries.has(input.country)
            ) {
              gleifEntity = candidate;
            }
          }
        }
      } else if (!gleifEntity && !hasExactGleifId && secProfile?.name) {
        const bySecName = await fetchGleifByFilter(
          "legalName",
          secProfile.name,
          input.country,
          cache,
          fetchImpl,
          waitUntil,
          0,
        );
        hits.push(bySecName.cacheHit);
        if (
          bySecName.entity &&
          corporateNamesAlign(bySecName.entity.legalName, secProfile.name, "strict")
        ) {
          gleifEntity = bySecName.entity;
        }
      }

      // Reconcile Stage 1 Wikidata metadata against resolved GLEIF entity (or requested country filter)
      if (gleifEntity && wikidataMeta) {
        if (!shouldAcceptWikidataForGleif(gleifEntity, wikidataMeta, input.country)) {
          wikidataMeta = null;
        }
      } else if (!gleifEntity && wikidataMeta && input.country) {
        const wdCountry = inferWikidataCountry(wikidataMeta);
        if (wdCountry !== input.country) {
          wikidataMeta = null;
        }
      }

      // If caller passed LEI/BIC/ISIN/CIK without Stage 1 Wikidata lookup, enrich using resolved legal name
      if (!wikidataMeta && !wikidataSearchTerm && (gleifEntity?.legalName || secProfile?.name)) {
        const fallbackName = gleifEntity?.legalName ?? secProfile?.name ?? "";
        const wdByName = await fetchWikidataCorporateMeta(
          fallbackName,
          cache,
          fetchImpl,
          waitUntil
        ).catch(() => {
          partialEnrichment = true;
          return null;
        });
        if (wdByName) {
          hits.push(wdByName.cacheHit);
          const candidateWd = wdByName.data;
          if (candidateWd && gleifEntity) {
            if (shouldAcceptWikidataForGleif(gleifEntity, candidateWd, input.country)) {
              wikidataMeta = candidateWd;
            }
          } else if (candidateWd && secProfile) {
            const cikMatches = !candidateWd.cik || candidateWd.cik === secProfile.cik;
            if (cikMatches && corporateNamesAlign(secProfile.name, candidateWd.label, "strict")) {
              wikidataMeta = candidateWd;
            }
          }
        }
      }

      // Cross-check combined identifiers against the resolved primary entity
      if (gleifEntity) {
        if (input.lei && input.bic && !bicMatchesGleifEntity(input.bic, gleifEntity)) {
          identifierMismatch = true;
        }
        if (gleifIsinRes && (!gleifIsinRes.entity || gleifIsinRes.entity.lei !== gleifEntity.lei)) {
          identifierMismatch = true;
        }
        if (
          (hasExactGleifId || Boolean(input.cik)) &&
          userNameQuery &&
          !corporateNamesAlign(gleifEntity.legalName, userNameQuery, "query_hint")
        ) {
          identifierMismatch = true;
        }
        if (input.lei && input.country) {
          const gleifCountries = getGleifCountries(gleifEntity);
          if (gleifCountries.size > 0 && !gleifCountries.has(input.country)) {
            identifierMismatch = true;
          }
        }
        if (secProfile && !secProfileAlignsWithGleif(secProfile, gleifEntity, wikidataMeta)) {
          identifierMismatch = true;
          secProfile = null;
        } else if (input.cik && !secProfile && wikidataMeta?.cik && wikidataMeta.cik !== input.cik) {
          identifierMismatch = true;
        }
      } else if (secProfile) {
        if (hasExactGleifId) {
          identifierMismatch = true;
        } else if (
          userNameQuery &&
          !corporateNamesAlign(secProfile.name, userNameQuery, "query_hint")
        ) {
          identifierMismatch = true;
        }
      }

      // If neither GLEIF nor SEC matched and Wikidata threw an upstream error, fail closed 502 instead of false 404
      if (!gleifEntity && !secProfile && !wikidataMeta) {
        if (wikidataError) {
          throw wikidataError;
        }
        c.set("cache_status", "MISS");
        c.set("upstream_error", "ENTITY_NOT_FOUND");
        return c.json(
          {
            error: "ENTITY_NOT_FOUND",
            message: `No registered corporate entity matched '${targetLabel}' across GLEIF LEI, SEC EDGAR, or Wikidata. Payment was not settled.`,
          },
          404
        );
      }

      // Stage 2: Ownership parents (GLEIF), opportunistic SEC EDGAR (from reconciled Wikidata P5531 CIK), and USAspending awards
      const resolvedLei = gleifEntity?.lei ?? null;
      const opportunisticCik =
        !secProfile && !input.cik && !identifierMismatch && wikidataMeta?.cik
          ? wikidataMeta.cik
          : null;
      const canonicalName =
        gleifEntity?.legalName ?? secProfile?.name ?? wikidataMeta?.label ?? targetLabel;

      let usaSpendingSucceeded = true;
      const [directParentRes, ultimateParentRes, secExtraRes, usaSpendingRes] = await Promise.all([
        resolvedLei && gleifEntity?.hasDirectParentLink !== false
          ? fetchGleifParent(resolvedLei, "direct-parent", cache, fetchImpl, waitUntil)
          : Promise.resolve(null),
        resolvedLei && gleifEntity?.hasUltimateParentLink !== false
          ? fetchGleifParent(resolvedLei, "ultimate-parent", cache, fetchImpl, waitUntil)
          : Promise.resolve(null),
        opportunisticCik
          ? fetchSecEdgarSubmissions(opportunisticCik, cache, fetchImpl, waitUntil, 0).catch(() => {
              partialEnrichment = true;
              return null;
            })
          : Promise.resolve(null),
        fetchUsaSpendingAwards(canonicalName, cache, fetchImpl, waitUntil).catch(
          (): { data: UsaSpendingBrief; cacheHit: boolean } => {
            partialEnrichment = true;
            usaSpendingSucceeded = false;
            return {
              data: { matched_awards_returned: 0, top_awards_total_usd: 0, top_awards: [] },
              cacheHit: false,
            };
          }
        ),
      ]);

      if (directParentRes) hits.push(directParentRes.cacheHit);
      if (ultimateParentRes) hits.push(ultimateParentRes.cacheHit);
      if (secExtraRes) {
        hits.push(secExtraRes.cacheHit);
        if (
          secExtraRes.data &&
          (!gleifEntity ||
            wikidataMeta?.lei === gleifEntity.lei ||
            corporateNamesAlign(gleifEntity.legalName, secExtraRes.data.name, "strict"))
        ) {
          secProfile = secExtraRes.data;
        }
      }
      hits.push(usaSpendingRes.cacheHit);

      const cacheStatus: CacheStatus = hits.every(Boolean)
        ? "HIT"
        : hits.some(Boolean)
          ? "PARTIAL"
          : "MISS";
      c.set("cache_status", cacheStatus);

      const body = computeCompanyVerify({
        gleifEntity,
        directParent: directParentRes?.parent ?? null,
        ultimateParent: ultimateParentRes?.parent ?? null,
        wikidataMeta,
        secProfile,
        usaSpending: usaSpendingRes.data,
        usaSpendingSucceeded,
        partialEnrichment,
        identifierMismatch,
        nowMs: nowProvider(),
      });

      c.set(
        "query_target",
        gleifEntity?.lei ?? (secProfile ? `cik:${secProfile.cik}` : telemetryTarget),
      );
      c.set("upstream_source", body.metadata.sources.join(","));
      return c.json(body, 200);
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : "COMPANY_VERIFY_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "Primary corporate registry (GLEIF LEI or SEC EDGAR) unavailable; refusing to guess entity legal status. Payment was not settled.",
        },
        502
      );
    }
  };
}

export const companyVerifyHandler = createCompanyVerifyHandler();
