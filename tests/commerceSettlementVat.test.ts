import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import { createVatVerifyHandler } from "../src/packs/commerce/routes/vatVerify";
import type { AppBindings } from "../src/types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("commerce pack — /v1/commerce/vat-verify", () => {
  it("verifies live EU VIES VAT, resolves GLEIF BIC, flags cross-country IBAN swaps, omits legal advice booleans, and fails closed 502 on MS_UNAVAILABLE", async () => {
    const cache = new BoundedTtlCache(64);
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("ec.europa.eu/taxation_customs/vies/rest-api/ms/IE/vat/6388047V")) {
        return jsonResponse({
          isValid: true,
          requestDate: "2026-11-27T18:59:20.272Z",
          userError: "VALID",
          name: "GOOGLE IRELAND LIMITED",
          address: "3RD FLOOR, GORDON HOUSE, BARROW STREET, DUBLIN 4",
        });
      }
      if (url.includes("ec.europa.eu/taxation_customs/vies/rest-api/ms/DE/vat/122268496")) {
        // Member state national database unavailable -> MUST return HTTP 502, never false invalid!
        return jsonResponse({
          isValid: false,
          userError: "MS_UNAVAILABLE",
          name: "---",
          address: "---",
        });
      }
      if (url.includes("api.gleif.org/api/v1/lei-records") && url.includes("DEUTDEFF500")) {
        return jsonResponse({ data: [] });
      }
      if (url.includes("api.gleif.org/api/v1/lei-records") && url.includes("DEUTDEFFXXX")) {
        return jsonResponse({
          data: [
            {
              id: "7LTWFZYICNSX8D621K86",
              attributes: {
                entity: {
                  legalName: { name: "DEUTSCHE BANK AKTIENGESELLSCHAFT" },
                  legalAddress: { country: "DE", city: "FRANKFURT AM MAIN" },
                  status: "ACTIVE",
                },
                registration: { status: "ISSUED" },
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const app = new Hono<AppBindings>();
    app.get("/v1/commerce/vat-verify", createVatVerifyHandler({ cache, fetchImpl: mockFetch }));

    // 1. Irish VAT paired with a German IBAN + branch BIC DEUTDEFF500 (falls back to head-office DEUTDEFFXXX) -> REVIEW_MISMATCH + IBAN_VAT_COUNTRY_MISMATCH
    const mismatchRes = await app.request(
      "http://localhost/v1/commerce/vat-verify?vat=IE6388047V&iban=DE89370400440532013000&bic=DEUTDEFF500&lei=HWUPKR0MPOU8FGXBT394",
    );
    expect(mismatchRes.status).toBe(200);
    const mismatchBody = (await mismatchRes.json()) as {
      identifier_check_status: string;
      vies_registration_active: boolean;
      fraud_flags: string[];
      vat: { valid: boolean; registered_name: string };
      iban: { valid: boolean; country_code: string };
      bic: { valid_format: boolean; gleif_bank_name: string };
      lei: { valid: boolean };
      metadata: { attributions: unknown[] };
    };
    expect(mismatchBody.vat.valid).toBe(true);
    expect(mismatchBody.vat.registered_name).toBe("GOOGLE IRELAND LIMITED");
    expect(mismatchBody.vies_registration_active).toBe(true);
    expect("reverse_charge_eligible" in mismatchBody).toBe(false);
    expect("invoice_gate" in mismatchBody).toBe(false);
    expect(mismatchBody.iban.valid).toBe(true);
    expect(mismatchBody.bic.gleif_bank_name).toBe("DEUTSCHE BANK AKTIENGESELLSCHAFT");
    expect(mismatchBody.lei.valid).toBe(true);
    expect(mismatchBody.fraud_flags).toContain("IBAN_VAT_COUNTRY_MISMATCH");
    expect(mismatchBody.identifier_check_status).toBe("REVIEW_MISMATCH");
    expect(mismatchBody.metadata.attributions.length).toBeGreaterThan(0);

    // 2. VIES HTTP 200 with userError: MS_UNAVAILABLE -> strict fail-closed HTTP 502 (never cached, never settled)
    const unavailRes = await app.request("http://localhost/v1/commerce/vat-verify?vat=DE122268496");
    expect(unavailRes.status).toBe(502);
    const unavailBody = (await unavailRes.json()) as { upstream_error: string };
    expect(unavailBody.upstream_error).toContain("VIES_MS_UNAVAILABLE");

    // 3. Invalid query (UK GB VAT not in VIES) -> 400
    const gbRes = await app.request("http://localhost/v1/commerce/vat-verify?vat=GB123456789");
    expect(gbRes.status).toBe(400);
  });
});
