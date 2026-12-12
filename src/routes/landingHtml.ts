// Barrel re-export for modular Swiss Grid SSR UI (src/ui/*)
// IMPORTANT: Never import @x402/* or @coinbase/x402 in this file to keep GET / cold starts < 10ms.

export { renderLandingHtml } from "../ui/homePage";
export {
  buildAttributionsMarkdown,
  buildPrivacyMarkdown,
  buildTermsMarkdown,
  type OperatorImprint,
  renderAttributionsHtml,
  renderPrivacyHtml,
  renderTermsHtml,
  resolveOperatorImprint,
} from "../ui/legalPages";
export {
  buildNotFoundMarkdown,
  renderMcpGuideHtml,
  renderNotFoundHtml,
  renderPaywallHtml,
} from "../ui/protocolPages";
export {
  buildSampleDetailMarkdown,
  buildSamplesIndexMarkdown,
  renderSampleDetailHtml,
  renderSamplesIndexHtml,
} from "../ui/samplesPage";
export { renderSetupHtml } from "../ui/setupPage";
export {
  renderAboutHtml,
  renderContactHtml,
  renderDocsHtml,
  renderPricingHtml,
} from "../ui/subPages";
