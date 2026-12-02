-- Store coarse Cloudflare edge ISO-2 country code strictly on SETTLED rows for EU VAT location evidence (no raw IPs)
ALTER TABLE api_requests ADD COLUMN payer_country TEXT;

-- Partial covering index for daily pruning of 5xx UNSETTLED_ERROR rows (> 90d) without full table scans
CREATE INDEX IF NOT EXISTS idx_api_requests_server_error_prune
  ON api_requests (outcome, created_at ASC, http_status)
  WHERE outcome = 'UNSETTLED_ERROR' AND http_status NOT IN (400, 404, 405, 503);
