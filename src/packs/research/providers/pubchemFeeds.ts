import { type BoundedTtlCache, TTL_MS, withTwoTierCache } from "../../../lib/cache";
import { fetchJsonWithTimeout, UpstreamError } from "../../../lib/http";
import { roundToOrNull, toFiniteNumber } from "../../../lib/numbers";
import { type ChemHazardInput, isValidCasRegistryNumber } from "../validation";
import { getNegativeCache, NEGATIVE_CACHE_TTL_MS } from "./negativeCache";

export function stripTrailingBracketNote(text: string): string {
  let s = text.trim();
  if (s.endsWith("]")) {
    const openIdx = s.lastIndexOf("[");
    if (openIdx !== -1 && s.indexOf("]", openIdx + 1) === s.length - 1) {
      s = s.slice(0, openIdx).trimEnd();
    }
  }
  return s.replace(/\s+/g, " ").trim();
}

const PUBCHEM_PUG = "https://pubchem.ncbi.nlm.nih.gov/rest/pug";
const PUBCHEM_PUG_VIEW = "https://pubchem.ncbi.nlm.nih.gov/rest/pug_view/data/compound";
const PROPERTY_LIST =
  "Title,MolecularFormula,MolecularWeight,IUPACName,ConnectivitySMILES,SMILES,InChIKey,XLogP";

const EC_NUMBER_REGEX = /^\d{3}-\d{3}-\d$/;
const CAS_CANDIDATE_REGEX = /^[1-9]\d{1,6}-\d{2}-\d$/;

const PICTOGRAM_LABELS: Readonly<Record<string, string>> = {
  GHS01: "Explosive",
  GHS02: "Flammable",
  GHS03: "Oxidizer",
  GHS04: "Compressed Gas",
  GHS05: "Corrosive",
  GHS06: "Acute Toxic",
  GHS07: "Irritant",
  GHS08: "Health Hazard",
  GHS09: "Environmental Hazard",
};

export interface PubChemCompoundProps {
  cid: number;
  title: string;
  iupacName: string | null;
  molecularFormula: string | null;
  molecularWeight: number | null;
  smiles: string | null;
  inchikey: string | null;
  xlogp: number | null;
}

export interface PubChemSynonymsSummary {
  casRn: string | null;
  ecNumber: string | null;
  synonyms: string[];
}

export interface GhsPictogram {
  code: string;
  label: string;
}

export interface GhsHazardStatement {
  code: string;
  statement: string;
}

export interface ParsedGhsClassification {
  sectionFound: boolean;
  explicitlyNotClassified: boolean;
  signalWord: "Danger" | "Warning" | "None";
  pictograms: GhsPictogram[];
  hazardStatements: GhsHazardStatement[];
  precautionaryCodes: string[];
  echaSummary: string | null;
}

export interface PubChemHazardBundle {
  found: boolean;
  props: PubChemCompoundProps | null;
  synonyms: PubChemSynonymsSummary;
  ghs: ParsedGhsClassification;
  sources: string[];
  degraded?: boolean;
}

const MAX_PUBCHEM_SECTION_DEPTH = 16;

function collectInfoItems(
  node: unknown,
  out: Array<Record<string, unknown>> = [],
  depth: number = 0,
): Array<Record<string, unknown>> {
  if (!node || typeof node !== "object" || depth > MAX_PUBCHEM_SECTION_DEPTH) return out;
  const obj = node as Record<string, unknown>;
  if (Array.isArray(obj.Information)) {
    for (const info of obj.Information) {
      if (info && typeof info === "object") {
        out.push(info as Record<string, unknown>);
      }
    }
  }
  if (Array.isArray(obj.Section)) {
    for (const sec of obj.Section) {
      collectInfoItems(sec, out, depth + 1);
    }
  }
  return out;
}

export function parsePubChemGhsView(raw: unknown): ParsedGhsClassification {
  const record = (raw as { Record?: unknown } | null)?.Record;
  if (!record || typeof record !== "object") {
    throw new UpstreamError("PUBCHEM", "PUBCHEM_BAD_GHS_SCHEMA", "Invalid PubChem GHS payload");
  }

  const infos = collectInfoItems(record);
  const pictogramMap = new Map<string, string>();
  const hazardMap = new Map<string, string>();
  const pCodeSet = new Set<string>();
  let signalWord: "Danger" | "Warning" | "None" = "None";
  let explicitlyNotClassified = false;
  let echaSummary: string | null = null;

  for (const info of infos) {
    const name = typeof info.Name === "string" ? info.Name.trim() : "";
    const valObj = info.Value as { StringWithMarkup?: Array<Record<string, unknown>> } | undefined;
    const swm = Array.isArray(valObj?.StringWithMarkup) ? valObj.StringWithMarkup : [];

    if (name === "Pictogram(s)") {
      for (const item of swm) {
        if (!item || typeof item !== "object") continue;
        const markups = Array.isArray(item.Markup) ? item.Markup : [];
        for (const m of markups) {
          if (!m || typeof m !== "object") continue;
          const mo = m as Record<string, unknown>;
          const url = typeof mo.URL === "string" ? mo.URL : "";
          const ghsMatch = /(GHS0[1-9])\.svg/i.exec(url);
          if (ghsMatch?.[1]) {
            const code = ghsMatch[1].toUpperCase();
            const extra = typeof mo.Extra === "string" && mo.Extra.trim() ? mo.Extra.trim() : null;
            if (!pictogramMap.has(code)) {
              pictogramMap.set(code, extra ?? PICTOGRAM_LABELS[code] ?? code);
            }
          }
        }
      }
    } else if (name === "Signal") {
      for (const item of swm) {
        if (!item || typeof item !== "object") continue;
        const s = typeof item.String === "string" ? item.String.trim().toLowerCase() : "";
        if (s.includes("danger")) {
          signalWord = "Danger";
        } else if (s.includes("warning") && signalWord !== "Danger") {
          signalWord = "Warning";
        }
      }
    } else if (name === "GHS Hazard Statements") {
      for (const item of swm) {
        if (!item || typeof item !== "object") continue;
        const rawStr = typeof item.String === "string" ? item.String.trim() : "";
        if (/^not\s+classified$/i.test(rawStr)) {
          explicitlyNotClassified = true;
          continue;
        }
        const colonIdx = rawStr.indexOf(":");
        if (colonIdx > 0 && colonIdx < rawStr.length - 1) {
          const leftPart = rawStr.slice(0, colonIdx).trim();
          const rightPart = rawStr.slice(colonIdx + 1).trim();
          const parenIdx = leftPart.indexOf("(");
          const rawCodePart = (parenIdx >= 0 ? leftPart.slice(0, parenIdx) : leftPart).trim();
          const hCodeMatch = /^(H\d{3}[A-Za-z0-9+\s]*)$/.exec(rawCodePart);
          if (hCodeMatch?.[1] && rightPart.length > 0) {
            const code = hCodeMatch[1].replace(/\s+/g, "").toUpperCase();
            const cleaned = stripTrailingBracketNote(rightPart);
            if (!hazardMap.has(code) && cleaned.length > 0) {
              hazardMap.set(code, cleaned);
            }
          }
        }
      }
    } else if (name === "Precautionary Statement Codes") {
      for (const item of swm) {
        if (!item || typeof item !== "object") continue;
        const rawStr = typeof item.String === "string" ? item.String : "";
        const matches = rawStr.match(/P\d{3}(?:\+P\d{3})*/g);
        if (matches) {
          for (const p of matches) {
            pCodeSet.add(p);
          }
        }
      }
    } else if (name === "ECHA C&L Notifications Summary" || name === "Note") {
      for (const item of swm) {
        if (!item || typeof item !== "object") continue;
        const s = typeof item.String === "string" ? item.String.trim() : "";
        if (name === "ECHA C&L Notifications Summary" && !echaSummary && s.length > 0) {
          echaSummary = s.split(/(?<=\.)\s+/)[0] ?? s;
        }
        if (/does not meet GHS hazard criteria for (?:9\d|100)(?:\.\d+)?%/i.test(s)) {
          explicitlyNotClassified = true;
          if (!echaSummary) echaSummary = s;
        }
      }
    }
  }

  const pictograms = [...pictogramMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, label]) => ({ code, label }));
  const hazardStatements = [...hazardMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, statement]) => ({ code, statement }));
  const precautionaryCodes = [...pCodeSet].sort().slice(0, 20);

  return {
    sectionFound: true,
    explicitlyNotClassified,
    signalWord,
    pictograms,
    hazardStatements,
    precautionaryCodes,
    echaSummary,
  };
}

export function parsePubChemSynonyms(raw: unknown, title: string): PubChemSynonymsSummary {
  const list = (
    raw as { InformationList?: { Information?: Array<{ Synonym?: unknown[] }> } } | null
  )?.InformationList?.Information?.[0]?.Synonym;

  if (!Array.isArray(list)) {
    return { casRn: null, ecNumber: null, synonyms: [] };
  }

  let casRn: string | null = null;
  let ecNumber: string | null = null;
  const synonyms: string[] = [];
  const lowerTitle = title.toLowerCase();

  for (const rawItem of list) {
    if (typeof rawItem !== "string") continue;
    const s = rawItem.trim();
    if (!s) continue;

    if (casRn === null && CAS_CANDIDATE_REGEX.test(s) && isValidCasRegistryNumber(s)) {
      casRn = s;
      continue;
    }
    if (ecNumber === null && EC_NUMBER_REGEX.test(s)) {
      ecNumber = s;
      continue;
    }

    if (
      synonyms.length < 5 &&
      s.length >= 3 &&
      s.length <= 48 &&
      s.toLowerCase() !== lowerTitle &&
      !/^(?:DTXSID|CHEMBL|CHEBI|UNII|EINECS|NSC|HSDB|MFCD|AKOS|ZINC|EC\s)/i.test(s) &&
      !/^\d+-\d+-\d+$/.test(s) &&
      /^[A-Za-z0-9][A-Za-z0-9\s,()\-']+$/.test(s)
    ) {
      if (!synonyms.some((existing) => existing.toLowerCase() === s.toLowerCase())) {
        synonyms.push(s);
      }
    }
  }

  return { casRn, ecNumber, synonyms };
}

function buildPropsUrl(input: ChemHazardInput): string {
  if (input.kind === "cid") {
    return `${PUBCHEM_PUG}/compound/cid/${encodeURIComponent(input.normalizedValue)}/property/${PROPERTY_LIST}/JSON`;
  }
  if (input.kind === "inchikey") {
    return `${PUBCHEM_PUG}/compound/inchikey/${encodeURIComponent(input.normalizedValue)}/property/${PROPERTY_LIST}/JSON`;
  }
  return `${PUBCHEM_PUG}/compound/name/${encodeURIComponent(input.rawQuery)}/property/${PROPERTY_LIST}/JSON`;
}

export async function fetchPubChemHazardBundle(
  input: ChemHazardInput,
  cache: BoundedTtlCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: PubChemHazardBundle; cacheHit: boolean }> {
  const queryCacheKey = `chem:pubchem:v2:${input.kind}:${input.normalizedValue}`;
  const negativeCache = getNegativeCache(cache);
  if (negativeCache.get<true>(queryCacheKey).hit) {
    return {
      data: {
        found: false,
        props: null,
        synonyms: { casRn: null, ecNumber: null, synonyms: [] },
        ghs: {
          sectionFound: false,
          explicitlyNotClassified: false,
          signalWord: "None",
          pictograms: [],
          hazardStatements: [],
          precautionaryCodes: [],
          echaSummary: null,
        },
        sources: ["nih_pubchem_pug"],
      },
      cacheHit: true,
    };
  }

  const { value, cacheHit } = await withTwoTierCache<PubChemHazardBundle>({
    key: queryCacheKey,
    ttlMs: TTL_MS.CHEM_PUBCHEM,
    cache,
    waitUntil,
    shouldCache: (b) => b.found && !b.degraded,
    fetcher: async () => {
      const propsRes = await fetchJsonWithTimeout<{
        PropertyTable?: { Properties?: Array<Record<string, unknown>> };
      }>(buildPropsUrl(input), {
        provider: "PUBCHEM",
        allow404: true,
        timeoutMs: 4500,
        fetchImpl,
      });

      if (propsRes.status === "not_found") {
        return {
          found: false,
          props: null,
          synonyms: { casRn: null, ecNumber: null, synonyms: [] },
          ghs: {
            sectionFound: false,
            explicitlyNotClassified: false,
            signalWord: "None",
            pictograms: [],
            hazardStatements: [],
            precautionaryCodes: [],
            echaSummary: null,
          },
          sources: ["nih_pubchem_pug"],
        };
      }

      const firstProp = propsRes.data?.PropertyTable?.Properties?.[0];
      const cidNum = toFiniteNumber(firstProp?.CID);
      if (!firstProp || cidNum === null || !Number.isInteger(cidNum) || cidNum <= 0) {
        throw new UpstreamError(
          "PUBCHEM",
          "PUBCHEM_BAD_PROPS_SCHEMA",
          "Invalid PubChem PropertyTable response",
        );
      }

      const title =
        typeof firstProp.Title === "string" && firstProp.Title.trim().length > 0
          ? firstProp.Title.trim()
          : input.rawQuery;
      const props: PubChemCompoundProps = {
        cid: cidNum,
        title,
        iupacName: typeof firstProp.IUPACName === "string" ? firstProp.IUPACName.trim() : null,
        molecularFormula:
          typeof firstProp.MolecularFormula === "string" ? firstProp.MolecularFormula.trim() : null,
        molecularWeight: roundToOrNull(toFiniteNumber(firstProp.MolecularWeight) ?? Number.NaN, 4),
        smiles:
          typeof firstProp.ConnectivitySMILES === "string"
            ? firstProp.ConnectivitySMILES.trim()
            : typeof firstProp.SMILES === "string"
              ? firstProp.SMILES.trim()
              : typeof firstProp.CanonicalSMILES === "string"
                ? firstProp.CanonicalSMILES.trim()
                : null,
        inchikey: typeof firstProp.InChIKey === "string" ? firstProp.InChIKey.trim() : null,
        xlogp: roundToOrNull(toFiniteNumber(firstProp.XLogP) ?? Number.NaN, 3),
      };

      let degraded = false;
      const [ghsRes, synSettled] = await Promise.all([
        fetchJsonWithTimeout<unknown>(
          `${PUBCHEM_PUG_VIEW}/${cidNum}/JSON?heading=GHS+Classification`,
          {
            provider: "PUBCHEM",
            allow404: true,
            timeoutMs: 4500,
            retries: 0,
            maxBytes: 6 * 1024 * 1024,
            fetchImpl,
          },
        ),
        fetchJsonWithTimeout<unknown>(`${PUBCHEM_PUG}/compound/cid/${cidNum}/synonyms/JSON`, {
          provider: "PUBCHEM",
          allow404: true,
          timeoutMs: 4500,
          retries: 0,
          maxBytes: 6 * 1024 * 1024,
          fetchImpl,
        }).catch(() => {
          degraded = true;
          return { status: "not_found" as const };
        }),
      ]);

      const sources = ["nih_pubchem_pug"];
      let ghs: ParsedGhsClassification;
      if (ghsRes.status === "ok") {
        sources.push("nih_pubchem_ghs");
        ghs = parsePubChemGhsView(ghsRes.data);
      } else {
        ghs = {
          sectionFound: false,
          explicitlyNotClassified: false,
          signalWord: "None",
          pictograms: [],
          hazardStatements: [],
          precautionaryCodes: [],
          echaSummary: null,
        };
      }

      const synonyms: PubChemSynonymsSummary =
        synSettled.status === "ok"
          ? parsePubChemSynonyms(synSettled.data, title)
          : {
              casRn: input.kind === "cas" ? input.normalizedValue : null,
              ecNumber: null,
              synonyms: [],
            };

      if (synonyms.casRn === null && input.kind === "cas") {
        synonyms.casRn = input.normalizedValue;
      }

      return {
        found: true,
        props,
        synonyms,
        ghs,
        sources,
        degraded,
      };
    },
  });

  if (!value.found) {
    negativeCache.set(queryCacheKey, true, NEGATIVE_CACHE_TTL_MS);
  } else {
    negativeCache.delete(queryCacheKey);
  }

  return { data: value, cacheHit };
}
