import type { Hono } from "hono";
import type { AppBindings } from "../../types";
import { executionQuoteCheckHandler } from "./routes/executionQuoteCheck";
import { macroLiquidityHandler } from "./routes/macroLiquidity";
import { perpsScreenerHandler } from "./routes/perpsScreener";
import { perpsSnapshotHandler } from "./routes/perpsSnapshot";

export function registerMarketsPackRoutes(app: Hono<AppBindings>): void {
  app.get("/v1/perps/snapshot", perpsSnapshotHandler);
  app.get("/v1/perps/screener", perpsScreenerHandler);
  app.get("/v1/execution/quote-check", executionQuoteCheckHandler);
  app.get("/v1/macro/liquidity", macroLiquidityHandler);
}
