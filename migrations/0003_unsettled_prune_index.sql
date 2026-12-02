-- Partial covering index for daily cron pruning of non-revenue UNSETTLED_ERROR rows (400/404/405/503)

CREATE INDEX IF NOT EXISTS idx_api_requests_unsettled_prune
  ON api_requests (outcome, created_at ASC, http_status)
  WHERE outcome = 'UNSETTLED_ERROR' AND http_status IN (400, 404, 405, 503);
