const THEME_KEY = "exactjson_theme";
const SAFE_HTTP_URL_RE = /^https?:\/\//i;
const SAFE_INTERNAL_PATH_RE = /^\/(?!\/)/;
const SAFE_V1_PROBE_RE = /^\/v1\/[a-z0-9/_-]+(?:\?[^\s#]*)?$/i;
const JSON_TOKEN_RE =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\]:,])/g;

const PACK_SPECS = {
  all: {
    label: "All packs",
    plainTitle: "All 24 live tools",
    samplePathWithQuery: "/v1/oss/package-audit?package=lodash&ecosystem=npm",
    mcpRemotePath: "/mcp/all",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "all"],
  },
  markets: {
    label: "Markets",
    plainTitle: "Perpetuals & U.S. Macro",
    samplePathWithQuery: "/v1/perps/snapshot?coin=BTC",
    mcpRemotePath: "/mcp/markets",
    stdioArgs: ["-y", "exactjson-mcp"],
  },
  security: {
    label: "Security",
    plainTitle: "Code, Domain & MLOps Safety",
    samplePathWithQuery: "/v1/oss/package-audit?package=lodash&ecosystem=npm",
    mcpRemotePath: "/mcp/security",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "security"],
  },
  world: {
    label: "World",
    plainTitle: "Transport, Energy & Hazards",
    samplePathWithQuery: "/v1/aviation/airport-delays?airport=JFK",
    mcpRemotePath: "/mcp/world",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "world"],
  },
  commerce: {
    label: "Commerce",
    plainTitle: "Entities, VAT & Regulation",
    samplePathWithQuery: "/v1/commerce/vat-verify?vat=IE6388047V",
    mcpRemotePath: "/mcp/commerce",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "commerce"],
  },
  research: {
    label: "Research",
    plainTitle: "Papers, Chemicals & Trials",
    samplePathWithQuery: "/v1/science/citation-verify?doi=10.1038/s41586-021-03819-2",
    mcpRemotePath: "/mcp/research",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "research"],
  },
};

const timers = new WeakMap();
let lastStatusMessage = "";

function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function readJsonScript(id) {
  const el = document.getElementById(id);
  if (!(el instanceof HTMLScriptElement)) return null;
  try {
    return JSON.parse(el.textContent || "");
  } catch {
    return null;
  }
}

function isSafeHref(url) {
  return typeof url === "string" && (SAFE_HTTP_URL_RE.test(url) || SAFE_INTERNAL_PATH_RE.test(url));
}

function readStoredTheme() {
  try {
    const val = localStorage.getItem(THEME_KEY);
    return val === "carbon" || val === "paper" ? val : null;
  } catch {
    return null;
  }
}

function writeStoredTheme(theme) {
  try {
    if (theme === "carbon") {
      localStorage.setItem(THEME_KEY, "carbon");
    } else {
      localStorage.removeItem(THEME_KEY);
    }
  } catch {
    // Storage blocked in strict browser modes; theme still applies to current document
  }
}

function applyPolarity(theme) {
  const isCarbon = theme === "carbon";
  const root = document.documentElement;
  if (isCarbon) {
    root.dataset.theme = "carbon";
  } else {
    delete root.dataset.theme;
  }

  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute("content", isCarbon ? "dark" : "light");
  }

  const toggle = document.getElementById("polarity-toggle");
  if (toggle instanceof HTMLInputElement) {
    toggle.checked = isCarbon;
  }
}

function initPolarity() {
  const stored = readStoredTheme();
  if (stored === "carbon") {
    applyPolarity("carbon");
  } else {
    applyPolarity("paper");
    if (stored === "paper") {
      writeStoredTheme("paper");
    }
  }

  const toggle = document.getElementById("polarity-toggle");
  if (toggle instanceof HTMLInputElement) {
    toggle.addEventListener("change", () => {
      const next = toggle.checked ? "carbon" : "paper";
      applyPolarity(next);
      writeStoredTheme(next);
    });
  }

  window.addEventListener("storage", (event) => {
    if (event.key === THEME_KEY || event.key === null) {
      applyPolarity(event.newValue === "carbon" ? "carbon" : "paper");
    }
  });
}

function legacyCopy(text) {
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = Object.assign(document.createElement("textarea"), {
    value: text,
    className: "sr-copy-field",
  });
  field.setAttribute("readonly", "");
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

function reportCopy(button, ok) {
  const tip = button.nextElementSibling;
  const existingTimer = timers.get(button);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }
  button.removeAttribute("data-copied");
  button.removeAttribute("data-failed");

  let message = ok ? "Copied" : "Copy failed";
  if (message === lastStatusMessage) {
    message += "\u00A0";
  }
  lastStatusMessage = message;

  if (tip) {
    tip.textContent = "";
  }
  void button.offsetWidth;
  button.setAttribute(ok ? "data-copied" : "data-failed", "");
  if (tip) {
    requestAnimationFrame(() => {
      tip.textContent = message;
    });
  }

  timers.set(
    button,
    setTimeout(() => {
      button.removeAttribute("data-copied");
      button.removeAttribute("data-failed");
      if (tip) {
        tip.textContent = "";
      }
    }, 2000),
  );
}

async function copyTarget(button, target) {
  const text = target.matches("input, textarea") ? target.value : (target.textContent || "").trim();
  if (!text) return;

  try {
    await navigator.clipboard.writeText(text);
    reportCopy(button, true);
  } catch {
    try {
      if (!legacyCopy(text)) {
        throw new Error("Copy failed");
      }
      reportCopy(button, true);
    } catch {
      reportCopy(button, false);
    }
  }
}

function initCopyButtons() {
  if ("CommandEvent" in window) {
    document.addEventListener(
      "command",
      (event) => {
        if (
          typeof event.command === "string" &&
          event.command.startsWith("--copy") &&
          event.source instanceof HTMLElement &&
          event.target instanceof HTMLElement
        ) {
          void copyTarget(event.source, event.target);
        }
      },
      true,
    );
    return;
  }

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const button = event.target.closest('button[command^="--copy"]');
    if (!(button instanceof HTMLButtonElement)) return;
    const targetId = button.getAttribute("commandfor");
    if (!targetId) return;
    const target = document.getElementById(targetId);
    if (target instanceof HTMLElement) {
      void copyTarget(button, target);
    }
  });
}

function makeTokenSpan(className, text) {
  const span = document.createElement("span");
  span.className = className;
  span.textContent = text;
  return span;
}

function renderJsonTokens(codeEl, rawJson) {
  const frag = document.createDocumentFragment();
  let lastIndex = 0;

  for (const match of rawJson.matchAll(JSON_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      frag.append(document.createTextNode(rawJson.slice(lastIndex, idx)));
    }

    const [full, strLiteral, colonPart, boolNull, numLiteral, punc] = match;
    if (strLiteral !== undefined) {
      if (colonPart !== undefined) {
        frag.append(makeTokenSpan("tok-key", strLiteral));
        frag.append(makeTokenSpan("tok-punc", colonPart));
      } else {
        frag.append(makeTokenSpan("tok-str", strLiteral));
      }
    } else if (boolNull !== undefined || numLiteral !== undefined) {
      frag.append(makeTokenSpan("tok-num", full));
    } else if (punc !== undefined) {
      frag.append(makeTokenSpan("tok-punc", punc));
    } else {
      frag.append(document.createTextNode(full));
    }

    lastIndex = idx + full.length;
  }

  if (lastIndex < rawJson.length) {
    frag.append(document.createTextNode(rawJson.slice(lastIndex)));
  }

  codeEl.replaceChildren(frag);
}

function isOutsideDialogBounds(dialog, clientX, clientY) {
  const rect = dialog.getBoundingClientRect();
  return (
    clientY < rect.top ||
    clientY > rect.top + rect.height ||
    clientX < rect.left ||
    clientX > rect.left + rect.width
  );
}

function initDialogs() {
  let backdropPointerDownDialog = null;

  if (!("closedBy" in HTMLDialogElement.prototype)) {
    document.addEventListener("pointerdown", (event) => {
      if (
        event.target instanceof HTMLDialogElement &&
        (event.target.classList.contains("modal-dialog") ||
          event.target.classList.contains("cmd-dialog")) &&
        event.target.open &&
        isOutsideDialogBounds(event.target, event.clientX, event.clientY)
      ) {
        backdropPointerDownDialog = event.target;
      } else {
        backdropPointerDownDialog = null;
      }
    });

    document.addEventListener("pointerup", (event) => {
      const targetDialog = backdropPointerDownDialog;
      backdropPointerDownDialog = null;
      if (
        targetDialog instanceof HTMLDialogElement &&
        event.target === targetDialog &&
        targetDialog.open &&
        isOutsideDialogBounds(targetDialog, event.clientX, event.clientY)
      ) {
        targetDialog.close();
      }
    });
  }

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;

    const openTrigger = event.target.closest("[data-open-dialog]");
    if (openTrigger instanceof HTMLElement) {
      const dialogId = openTrigger.dataset.openDialog;
      if (dialogId === "cmd-palette-dialog") return;
      const dialog = dialogId ? document.getElementById(dialogId) : null;
      if (dialog instanceof HTMLDialogElement && !dialog.open) {
        dialog.showModal();
        const autofocusEl = dialog.querySelector("[autofocus]");
        if (autofocusEl instanceof HTMLElement) {
          autofocusEl.focus();
        }
      }
      return;
    }

    const closeTrigger = event.target.closest("[data-close-dialog]");
    if (closeTrigger instanceof HTMLElement) {
      const dialog = closeTrigger.closest("dialog");
      if (dialog instanceof HTMLDialogElement && dialog.open) {
        dialog.close();
      }
    }
  });
}

function initCommandPalette() {
  const dialog = document.getElementById("cmd-palette-dialog");
  const input = document.getElementById("cmd-palette-input");
  const resultsEl = document.getElementById("cmd-palette-results");
  const statusEl = document.getElementById("cmd-palette-status");
  if (
    !(dialog instanceof HTMLDialogElement) ||
    !(input instanceof HTMLInputElement) ||
    !(resultsEl instanceof HTMLElement)
  ) {
    return;
  }

  const rawItems = readJsonScript("portal-search-index");
  const items = Array.isArray(rawItems) ? rawItems : [];
  let activeIndex = 0;

  const isTypingTarget = (el) => {
    if (!(el instanceof HTMLElement)) return false;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
  };

  const renderMatches = (queryText) => {
    const query = queryText.trim().toLowerCase();
    const tokens = query.length > 0 ? query.split(/\s+/).filter(Boolean) : [];

    const scored = [];
    for (const item of items) {
      if (!item || typeof item !== "object" || !isSafeHref(item.href)) continue;
      if (tokens.length === 0) {
        if (item.kind === "endpoint" || item.kind === "page") {
          scored.push({ item, score: item.kind === "endpoint" ? 2 : 1 });
        }
        continue;
      }

      const titleLower = String(item.title || "").toLowerCase();
      const subLower = String(item.subtitle || "").toLowerCase();
      const kwLower = String(item.keywords || "").toLowerCase();
      const combined = `${titleLower} ${subLower} ${kwLower}`;

      if (!tokens.every((tok) => combined.includes(tok))) continue;
      let score = 1;
      if (titleLower.includes(query)) score += 6;
      if (titleLower.startsWith(query) || titleLower.includes(`/v1/${query}`)) score += 4;
      if (item.kind === "endpoint") score += 2;
      scored.push({ item, score });
    }

    scored.sort((a, b) => b.score - a.score);
    const visible = scored.slice(0, tokens.length === 0 ? 8 : 14);
    activeIndex = 0;

    const frag = document.createDocumentFragment();
    for (let i = 0; i < visible.length; i += 1) {
      const { item } = visible[i];
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.className = "cmd-item";
      a.href = item.href;
      a.dataset.cmdItem = "";
      if (item.kind === "example") {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
      a.setAttribute("aria-selected", i === 0 ? "true" : "false");

      const mainSpan = document.createElement("span");
      mainSpan.className = "cmd-item-main";

      const titleSpan = document.createElement("span");
      titleSpan.className = "cmd-item-title";
      if (item.kind === "endpoint") {
        const codeEl = document.createElement("code");
        codeEl.textContent = String(item.title || "");
        titleSpan.append(codeEl);
      } else {
        titleSpan.textContent = String(item.title || "");
      }

      const subSpan = document.createElement("span");
      subSpan.className = "cmd-item-sub";
      subSpan.textContent = String(item.subtitle || "");
      mainSpan.append(titleSpan, subSpan);

      const metaSpan = document.createElement("span");
      metaSpan.className = "cmd-item-meta";

      if (item.pack && Object.hasOwn(PACK_SPECS, item.pack)) {
        const chip = document.createElement("span");
        chip.className = "pack-chip flush";
        chip.dataset.pack = item.pack;
        const dot = document.createElement("span");
        dot.className = "pack-dot";
        dot.setAttribute("aria-hidden", "true");
        chip.append(dot, document.createTextNode(PACK_SPECS[item.pack].label));
        metaSpan.append(chip);
      } else {
        const kindPill = document.createElement("span");
        kindPill.className = "cmd-kind-pill";
        kindPill.textContent = String(item.kind || "link");
        metaSpan.append(kindPill);
      }

      if (item.price) {
        const priceSpan = document.createElement("span");
        priceSpan.className = "cmd-item-price";
        priceSpan.textContent = String(item.price);
        metaSpan.append(priceSpan);
      }

      a.append(mainSpan, metaSpan);
      li.append(a);
      frag.append(li);
    }

    resultsEl.replaceChildren(frag);
    if (statusEl) {
      if (tokens.length === 0) {
        statusEl.textContent = "Popular endpoints & portal pages — type to search all 24 tools";
      } else if (visible.length === 0) {
        statusEl.textContent = `No matches for "${queryText.trim()}"`;
      } else {
        statusEl.textContent = `${visible.length} match${visible.length === 1 ? "" : "es"}`;
      }
    }
  };

  const syncSelection = (nextIdx) => {
    const links = Array.from(resultsEl.querySelectorAll("[data-cmd-item]"));
    if (links.length === 0) return;
    activeIndex = ((nextIdx % links.length) + links.length) % links.length;
    for (let i = 0; i < links.length; i += 1) {
      const el = links[i];
      if (!(el instanceof HTMLElement)) continue;
      const selected = i === activeIndex;
      el.setAttribute("aria-selected", selected ? "true" : "false");
      if (selected) {
        el.scrollIntoView({ block: "nearest" });
      }
    }
  };

  const openPalette = () => {
    if (!dialog.open) {
      input.value = "";
      renderMatches("");
      dialog.showModal();
    }
    input.focus();
  };

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const trigger = event.target.closest('[data-open-dialog="cmd-palette-dialog"]');
    if (trigger instanceof HTMLElement) {
      event.preventDefault();
      openPalette();
    }
  });

  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (dialog.open) {
        dialog.close();
      } else {
        openPalette();
      }
      return;
    }

    if (
      event.key === "/" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !dialog.open &&
      !isTypingTarget(document.activeElement)
    ) {
      event.preventDefault();
      openPalette();
    }
  });

  input.addEventListener("input", () => {
    renderMatches(input.value);
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      dialog.close();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      syncSelection(activeIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      syncSelection(activeIndex - 1);
    } else if (event.key === "Enter") {
      const active = resultsEl.querySelector('[data-cmd-item][aria-selected="true"]');
      if (active instanceof HTMLAnchorElement) {
        event.preventDefault();
        dialog.close();
        if (active.target === "_blank") {
          window.open(active.href, "_blank", "noopener,noreferrer");
        } else {
          window.location.assign(active.href);
        }
      }
    }
  });

  resultsEl.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest("[data-cmd-item]")) {
      dialog.close();
    }
  });
}

function initHeroPlayground() {
  const root = document.querySelector("[data-hero-playground]");
  if (!(root instanceof HTMLElement)) return;

  const buttons = Array.from(root.querySelectorAll("[data-hero-ep]"));
  const codeEl = document.getElementById("hero-payload-json");
  const labelEl = root.querySelector("[data-hero-code-label]");
  const rawMetricEl = root.querySelector("[data-hero-raw-metric]");
  const exactMetricEl = root.querySelector("[data-hero-exact-metric]");
  const sampleLinkEl = root.querySelector("[data-hero-sample-link]");
  const receiptOkEl = root.querySelector('[data-pane="payload"] .receipt-ok');
  const payloadRadio = document.getElementById("hero-mode-payload");

  for (const btn of buttons) {
    if (!(btn instanceof HTMLButtonElement)) continue;
    btn.addEventListener("click", () => {
      const epId = btn.dataset.heroEp || "";
      const tpl = document.getElementById(`tpl-json-${epId}`);
      const rawJson =
        tpl instanceof HTMLTemplateElement ? (tpl.content.textContent || "").trim() : "";

      for (const other of buttons) {
        if (other instanceof HTMLElement) {
          other.setAttribute("aria-pressed", other === btn ? "true" : "false");
        }
      }

      if (payloadRadio instanceof HTMLInputElement && !payloadRadio.checked) {
        payloadRadio.checked = true;
      }
      if (labelEl && btn.dataset.heroLabel) {
        labelEl.textContent = btn.dataset.heroLabel;
      }
      if (rawMetricEl && btn.dataset.heroRaw) {
        rawMetricEl.textContent = btn.dataset.heroRaw;
      }
      if (exactMetricEl && btn.dataset.heroExact) {
        exactMetricEl.textContent = btn.dataset.heroExact;
      }
      if (sampleLinkEl instanceof HTMLAnchorElement && isSafeHref(btn.dataset.heroSampleUrl)) {
        sampleLinkEl.href = btn.dataset.heroSampleUrl;
      }
      if (receiptOkEl && btn.dataset.heroPrice) {
        const dot = document.createElement("span");
        dot.className = "sig-dot ok";
        dot.setAttribute("aria-hidden", "true");
        receiptOkEl.replaceChildren(
          dot,
          document.createTextNode(`HTTP 200 OK · ${btn.dataset.heroPrice}`),
        );
      }
      if (codeEl instanceof HTMLElement && rawJson) {
        renderJsonTokens(codeEl, rawJson);
      }
    });
  }
}

function initToolPreviewDialog() {
  const dialog = document.getElementById("tool-preview-dialog");
  const titleEl = document.getElementById("tool-preview-dialog-title");
  const eyebrowEl = dialog instanceof HTMLElement ? dialog.querySelector(".modal-eyebrow") : null;
  const summaryEl = document.getElementById("preview-dialog-summary");
  const urlCodeEl = document.getElementById("preview-dialog-url");
  const sampleLinkEl = document.getElementById("preview-dialog-sample-link");
  const codeLabelEl = document.getElementById("preview-dialog-code-label");
  const jsonEl = document.getElementById("preview-dialog-json");
  const connectBtn = document.getElementById("preview-dialog-connect");

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;

    const previewBtn = event.target.closest("[data-preview-tool]");
    if (previewBtn instanceof HTMLElement && dialog instanceof HTMLDialogElement) {
      const toolId = previewBtn.dataset.previewTool || "";
      const path = previewBtn.dataset.previewPath || "";
      const price = previewBtn.dataset.previewPrice || "";
      const summary = previewBtn.dataset.previewSummary || "";
      const sampleUrl = previewBtn.dataset.sampleUrl || "";
      const samplePage = previewBtn.dataset.samplePage || "";
      const rawPack = previewBtn.dataset.previewPack || "all";
      const pack = Object.hasOwn(PACK_SPECS, rawPack) ? rawPack : "all";
      const packLabel = PACK_SPECS[pack].label;

      if (titleEl) titleEl.textContent = path;
      if (eyebrowEl) {
        eyebrowEl.textContent = `Illustrative sample ($0.00) · ${price} · ${packLabel}`;
      }
      if (summaryEl) summaryEl.textContent = summary;
      if (urlCodeEl) urlCodeEl.textContent = sampleUrl;
      if (sampleLinkEl instanceof HTMLAnchorElement) {
        sampleLinkEl.href = SAFE_HTTP_URL_RE.test(samplePage) ? samplePage : "/samples";
      }
      if (codeLabelEl) {
        codeLabelEl.textContent = `Illustrative sample ($0.00) · ${path}`;
      }
      if (jsonEl instanceof HTMLElement) {
        const tpl = document.getElementById(`tpl-json-${toolId}`);
        const rawJson =
          tpl instanceof HTMLTemplateElement ? (tpl.content.textContent || "").trim() : "";
        renderJsonTokens(jsonEl, rawJson);
      }
      if (connectBtn instanceof HTMLElement) {
        connectBtn.dataset.connectPack = pack;
        connectBtn.textContent = `Connect ${packLabel} pack →`;
      }

      if (!dialog.open) {
        dialog.showModal();
      }
      return;
    }

    const jumpLink = event.target.closest("[data-jump-pack]");
    if (jumpLink instanceof HTMLElement) {
      const pack = jumpLink.dataset.jumpPack || "";
      if (!Object.hasOwn(PACK_SPECS, pack) || pack === "all") return;
      event.preventDefault();

      const searchInput = document.getElementById("endpoint-search");
      if (searchInput instanceof HTMLInputElement) {
        searchInput.value = "";
      }

      const radio = document.getElementById(`pack-tab-${pack}`);
      if (radio instanceof HTMLInputElement) {
        radio.checked = true;
        radio.dispatchEvent(new Event("change", { bubbles: true }));
      }

      const endpoints = document.getElementById("endpoints");
      endpoints?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
  });

  if (connectBtn instanceof HTMLButtonElement && dialog instanceof HTMLDialogElement) {
    connectBtn.addEventListener("click", () => {
      const rawPack = connectBtn.dataset.connectPack || "all";
      const pack = Object.hasOwn(PACK_SPECS, rawPack) ? rawPack : "all";
      dialog.close();

      const quickstart = document.getElementById("quickstart");
      if (quickstart instanceof HTMLElement) {
        quickstart.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth" });
        const packBtn = quickstart.querySelector(`[data-gen-pack="${pack}"]`);
        if (packBtn instanceof HTMLButtonElement) {
          packBtn.click();
        }
      }
    });
  }
}

function buildVibePrompt(baseUrl, packId) {
  const spec = PACK_SPECS[packId];
  const scopeNote =
    packId === "all"
      ? `all 5 ExactJSON packs (${baseUrl}/mcp/all or any /v1/* endpoint)`
      : `the ExactJSON ${spec.label} pack (${spec.plainTitle} — ${baseUrl}${spec.mcpRemotePath})`;

  return `Read ${baseUrl}/llms.txt and connect my app to ${scopeNote}.

Requirements:
1. Use @x402/fetch with @x402/evm/exact/client in TypeScript, x402[httpx,evm] (x402HttpxClient) in Python, or exactjson-mcp if wiring an MCP client.
2. Read BUYER_PRIVATE_KEY from environment variables (.env only, add .env to .gitignore, never hardcode keys).
3. Enforce a hard spend limit of maxAmountPerPayment: "$0.05" (or max_amount_per_payment: "$0.05" in Python).
4. Handle non-200 responses cleanly (400/404/502/503 cost $0.00 — never treat 502 as safe).
5. Start by testing ${baseUrl}${spec.samplePathWithQuery} and show me the parsed JSON result.`;
}

function buildMcpConfig(packId) {
  const spec = PACK_SPECS[packId];
  const serverKey = packId === "all" ? "exactjson" : `exactjson-${packId}`;
  return JSON.stringify(
    {
      mcpServers: {
        [serverKey]: {
          command: "npx",
          args: [...spec.stdioArgs],
          env: {
            BUYER_PRIVATE_KEY: "0xYOUR_BASE_WALLET_PRIVATE_KEY",
            MAX_PAYMENT_USD: "$0.05",
          },
        },
      },
    },
    null,
    2,
  );
}

function buildEndpointTsSnippet(fullUrl, network) {
  return `import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const key = process.env.BUYER_PRIVATE_KEY as \`0x\${string}\`;
const client = new x402Client()
  .setSpendControls({ maxAmountPerPayment: "$0.05" })
  .registerPolicy((_v, reqs) => reqs.filter((r) => r.network === "${network}"));
registerExactEvmScheme(client, { signer: privateKeyToAccount(key) });

const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("${fullUrl}");
console.log(await res.json());`;
}

function buildEndpointPythonSnippet(fullUrl, network) {
  return `import asyncio, os
from eth_account import Account
from x402 import x402Client
from x402.http.clients import x402HttpxClient
from x402.mechanisms.evm import EthAccountSigner
from x402.mechanisms.evm.exact.register import register_exact_evm_client

signer = EthAccountSigner(Account.from_key(os.environ["BUYER_PRIVATE_KEY"]))
client = (
    x402Client()
    .set_spend_controls({"max_amount_per_payment": "$0.05"})
    .register_policy(lambda _v, reqs: [r for r in reqs if r.network == "${network}"])
)
register_exact_evm_client(client, signer, networks="${network}")

async def main() -> None:
    async with x402HttpxClient(client) as http:
        res = await http.get("${fullUrl}")
        print(res.json())

asyncio.run(main())`;
}

function buildSdkSnippet(baseUrl, packId, network) {
  const spec = PACK_SPECS[packId];
  return buildEndpointTsSnippet(`${baseUrl}${spec.samplePathWithQuery}`, network);
}

function buildPythonSdkSnippet(baseUrl, packId, network) {
  const spec = PACK_SPECS[packId];
  return buildEndpointPythonSnippet(`${baseUrl}${spec.samplePathWithQuery}`, network);
}

function buildZeroKeySnippet(baseUrl, packId) {
  const spec = PACK_SPECS[packId];
  const liveUrl = `${baseUrl}${spec.samplePathWithQuery}`;
  return `# Option A — AgentCash CLI (zero exported private keys; pays /v1/* over HTTP)
npx agentcash@latest fetch "${liveUrl}"

# Option B — Coinbase Wallet MCP (zero exported private keys; call HTTP /v1/* via Wallet MCP)
# Connect https://wallet-mcp.coinbase.com in your MCP host, then ask your agent to fetch:
# ${liveUrl}

# Note: x402-native MCP clients can connect directly to:
# ${baseUrl}${spec.mcpRemotePath}`;
}

function initSetupGenerator() {
  const generators = Array.from(document.querySelectorAll("[data-setup-generator]"));
  const urlPack = new URLSearchParams(window.location.search).get("pack") || "";

  for (const gen of generators) {
    if (!(gen instanceof HTMLElement)) continue;

    const rawBaseUrl = (gen.dataset.baseUrl || "").trim().replace(/\/+$/, "");
    const baseUrl = SAFE_HTTP_URL_RE.test(rawBaseUrl) ? rawBaseUrl : window.location.origin;
    const rawNetwork = (gen.dataset.network || "").trim();
    const network = /^eip155:\d+$/.test(rawNetwork) ? rawNetwork : "eip155:8453";
    const packButtons = Array.from(gen.querySelectorAll("[data-gen-pack]"));
    const tabsBar = gen.querySelector(".gen-tabs");
    const modeRadios = Array.from(gen.querySelectorAll("[data-gen-radio]"));
    const statusEl = gen.querySelector("[data-gen-status]");
    const promptLabelEl = gen.querySelector('[data-gen-label="prompt"]');
    const mcpLabelEl = gen.querySelector('[data-gen-label="mcp"]');
    const sdkLabelEl = gen.querySelector('[data-gen-label="sdk"]');
    const pythonLabelEl = gen.querySelector('[data-gen-label="python"]');
    const zeroKeyLabelEl = gen.querySelector('[data-gen-label="zerokey"]');
    const promptCodeEl = gen.querySelector('[data-gen-code="prompt"]');
    const mcpCodeEl = gen.querySelector('[data-gen-code="mcp"]');
    const sdkCodeEl = gen.querySelector('[data-gen-code="sdk"]');
    const pythonCodeEl = gen.querySelector('[data-gen-code="python"]');
    const zeroKeyCodeEl = gen.querySelector('[data-gen-code="zerokey"]');
    const remoteUrlEl = gen.querySelector("[data-gen-remote-url]");

    const selectPack = (packId) => {
      if (!Object.hasOwn(PACK_SPECS, packId)) return;
      const spec = PACK_SPECS[packId];

      for (const btn of packButtons) {
        if (!(btn instanceof HTMLElement)) continue;
        btn.setAttribute("aria-pressed", btn.dataset.genPack === packId ? "true" : "false");
      }

      if (statusEl) {
        statusEl.textContent =
          packId === "all"
            ? `Selected: ${spec.plainTitle} · Single packs (≤ 15 tools) give sharpest MCP tool selection`
            : `Selected: ${spec.label} (${spec.plainTitle}) · Remote MCP: ${spec.mcpRemotePath}`;
      }
      if (promptLabelEl) promptLabelEl.textContent = `Agent Prompt · ${spec.plainTitle}`;
      if (mcpLabelEl) mcpLabelEl.textContent = `Local MCP · npx ${spec.stdioArgs.join(" ")}`;
      if (sdkLabelEl) sdkLabelEl.textContent = `TypeScript · ${spec.plainTitle}`;
      if (pythonLabelEl) pythonLabelEl.textContent = `Python · ${spec.plainTitle}`;
      if (zeroKeyLabelEl) zeroKeyLabelEl.textContent = `Zero-Key · ${spec.plainTitle}`;
      if (promptCodeEl) promptCodeEl.textContent = buildVibePrompt(baseUrl, packId);
      if (mcpCodeEl instanceof HTMLElement) {
        renderJsonTokens(mcpCodeEl, buildMcpConfig(packId));
      }
      if (sdkCodeEl) sdkCodeEl.textContent = buildSdkSnippet(baseUrl, packId, network);
      if (pythonCodeEl) pythonCodeEl.textContent = buildPythonSdkSnippet(baseUrl, packId, network);
      if (zeroKeyCodeEl) zeroKeyCodeEl.textContent = buildZeroKeySnippet(baseUrl, packId);
      if (remoteUrlEl) remoteUrlEl.textContent = `${baseUrl}${spec.mcpRemotePath}`;
    };

    for (const btn of packButtons) {
      if (!(btn instanceof HTMLButtonElement)) continue;
      btn.addEventListener("click", () => {
        const packId = btn.dataset.genPack || "";
        selectPack(packId);
      });
    }

    if (urlPack && Object.hasOwn(PACK_SPECS, urlPack)) {
      selectPack(urlPack);
    }

    for (const radio of modeRadios) {
      if (!(radio instanceof HTMLInputElement)) continue;
      radio.addEventListener("change", () => {
        if (!(tabsBar instanceof HTMLElement)) return;
        const label = gen.querySelector(`label[for="${CSS.escape(radio.id)}"]`);
        if (!(label instanceof HTMLElement)) return;
        const targetLeft = Math.max(
          0,
          label.offsetLeft - Math.max(0, (tabsBar.clientWidth - label.offsetWidth) / 2),
        );
        tabsBar.scrollTo({
          left: targetLeft,
          behavior: prefersReducedMotion() ? "auto" : "smooth",
        });
      });
    }
  }
}

function decodeBase64JsonSafe(rawHeader) {
  if (typeof rawHeader !== "string" || rawHeader.trim().length === 0) return null;
  try {
    const normalized = rawHeader.trim().replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const text = new TextDecoder().decode(bytes);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function renderProbeBadges(container, badges) {
  const frag = document.createDocumentFragment();
  for (const badge of badges) {
    const span = document.createElement("span");
    span.className = badge.tone ? `probe-badge ${badge.tone}` : "probe-badge";
    span.textContent = badge.text;
    frag.append(span);
  }
  container.replaceChildren(frag);
}

function initLive402Probes() {
  const blocks = Array.from(document.querySelectorAll("[data-probe-402]"));

  for (const block of blocks) {
    if (!(block instanceof HTMLElement)) continue;
    const trigger = block.querySelector("[data-probe-trigger]");
    const output = block.querySelector("[data-probe-output]");
    const metaEl = block.querySelector("[data-probe-meta]");
    const jsonEl = block.querySelector("[data-probe-json]");
    if (
      !(trigger instanceof HTMLButtonElement) ||
      !(output instanceof HTMLElement) ||
      !(metaEl instanceof HTMLElement) ||
      !(jsonEl instanceof HTMLElement)
    ) {
      continue;
    }

    let inFlight = false;
    let cooldownUntil = 0;

    trigger.addEventListener("click", async () => {
      const now = Date.now();
      if (inFlight || now < cooldownUntil) return;
      const probePath = (block.dataset.probePath || "").trim();
      if (!SAFE_V1_PROBE_RE.test(probePath)) return;

      inFlight = true;
      trigger.disabled = true;
      trigger.textContent = "Probing edge...";
      const started = performance.now();

      try {
        const res = await fetch(probePath, {
          method: "GET",
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        const elapsedMs = Math.max(1, Math.round(performance.now() - started));
        const paymentReqHeader = res.headers.get("PAYMENT-REQUIRED");
        const decodedHeader = decodeBase64JsonSafe(paymentReqHeader);
        let bodyJson = null;
        try {
          bodyJson = await res.json();
        } catch {
          bodyJson = null;
        }

        const firstAccept =
          decodedHeader && Array.isArray(decodedHeader.accepts) ? decodedHeader.accepts[0] : null;
        const badges = [
          {
            text: `HTTP ${res.status}`,
            tone: res.status === 402 ? "ok" : "warn",
          },
          { text: `${elapsedMs} ms` },
          { text: "$0.00 charged", tone: "ok" },
        ];
        if (firstAccept && typeof firstAccept.network === "string") {
          badges.push({ text: firstAccept.network });
        }

        renderProbeBadges(metaEl, badges);
        const displayPayload = {
          status: res.status,
          latency_ms: elapsedMs,
          charged_usd: "$0.00",
          ...(decodedHeader ? { payment_required_header: decodedHeader } : {}),
          ...(bodyJson ? { response_body: bodyJson } : {}),
        };
        renderJsonTokens(jsonEl, JSON.stringify(displayPayload, null, 2));
        output.hidden = false;
      } catch {
        renderProbeBadges(metaEl, [{ text: "Network error · $0.00 charged", tone: "warn" }]);
        jsonEl.textContent = "Could not reach same-origin endpoint.";
        output.hidden = false;
      } finally {
        inFlight = false;
        cooldownUntil = Date.now() + 1200;
        trigger.disabled = false;
        trigger.textContent = "Probe 402 ($0.00)";
      }
    });
  }
}

function initHealthProbe() {
  const root = document.querySelector("[data-health-probe]");
  if (!(root instanceof HTMLElement)) return;
  const trigger = root.querySelector("[data-health-trigger]");
  const output = root.querySelector("[data-health-output]");
  const metaEl = root.querySelector("[data-health-meta]");
  const jsonEl = root.querySelector("[data-health-json]");
  if (
    !(trigger instanceof HTMLButtonElement) ||
    !(output instanceof HTMLElement) ||
    !(metaEl instanceof HTMLElement) ||
    !(jsonEl instanceof HTMLElement)
  ) {
    return;
  }

  let inFlight = false;
  trigger.addEventListener("click", async () => {
    if (inFlight) return;
    inFlight = true;
    trigger.disabled = true;
    trigger.textContent = "Checking...";
    const started = performance.now();

    try {
      const res = await fetch("/health", {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      const elapsedMs = Math.max(1, Math.round(performance.now() - started));
      const payload = await res.json();
      renderProbeBadges(metaEl, [
        { text: `HTTP ${res.status}`, tone: res.ok ? "ok" : "warn" },
        { text: `${elapsedMs} ms` },
        { text: "$0.00", tone: "ok" },
      ]);
      renderJsonTokens(jsonEl, JSON.stringify(payload, null, 2));
      output.hidden = false;
    } catch {
      renderProbeBadges(metaEl, [{ text: "Request failed", tone: "warn" }]);
      jsonEl.textContent = "Could not reach /health.";
      output.hidden = false;
    } finally {
      inFlight = false;
      trigger.disabled = false;
      trigger.textContent = "Check live health ($0.00)";
    }
  });
}

function initDocsConsole() {
  const consoleRoot = document.querySelector("[data-docs-console]");
  if (!(consoleRoot instanceof HTMLElement)) return;
  const data = readJsonScript("docs-console-data");
  if (!data || !Array.isArray(data.endpoints)) return;

  const baseUrl = SAFE_HTTP_URL_RE.test(data.baseUrl) ? data.baseUrl : window.location.origin;
  const network = typeof data.network === "string" ? data.network : "eip155:8453";
  const byId = new Map(data.endpoints.map((ep) => [ep.id, ep]));

  const pathEl = consoleRoot.querySelector("[data-console-path]");
  const priceEl = consoleRoot.querySelector("[data-console-price]");
  const codeLabelEl = consoleRoot.querySelector("[data-console-code-label]");
  const codeEl = document.getElementById("docs-console-code");
  const probeBlock = consoleRoot.querySelector("[data-probe-402]");
  const probeOutput = consoleRoot.querySelector("[data-probe-output]");
  const workbenchLink = document.querySelector("[data-console-workbench-link]");
  const langButtons = Array.from(consoleRoot.querySelectorAll("[data-console-lang]"));

  let activeEp = byId.get(consoleRoot.dataset.activeEp || "") || data.endpoints[0];
  let activeLang = "curl";

  const renderSnippet = () => {
    if (!activeEp || !(codeEl instanceof HTMLElement)) return;
    const relPath = activeEp.query ? `${activeEp.path}?${activeEp.query}` : activeEp.path;
    const fullUrl = `${baseUrl}${relPath}`;

    if (pathEl) pathEl.textContent = `GET ${activeEp.path}`;
    if (priceEl) priceEl.textContent = `${activeEp.priceFormatted} USDC`;
    if (probeBlock instanceof HTMLElement) {
      probeBlock.dataset.probePath = relPath;
    }
    if (workbenchLink instanceof HTMLAnchorElement) {
      workbenchLink.href = `${baseUrl}/samples/${activeEp.id}`;
    }

    if (activeLang === "curl") {
      if (codeLabelEl) codeLabelEl.textContent = `curl · GET ${activeEp.path}`;
      codeEl.textContent = `# Inspect live base64 x402 V2 PAYMENT-REQUIRED header ($0.00)\ncurl -i "${fullUrl}"`;
    } else if (activeLang === "agentcash") {
      if (codeLabelEl) codeLabelEl.textContent = `AgentCash · Zero-Key CLI`;
      codeEl.textContent = `npx agentcash@latest fetch "${fullUrl}"`;
    } else if (activeLang === "ts") {
      if (codeLabelEl) codeLabelEl.textContent = `TypeScript · @x402/fetch`;
      codeEl.textContent = buildEndpointTsSnippet(fullUrl, network);
    } else if (activeLang === "py") {
      if (codeLabelEl) codeLabelEl.textContent = `Python · x402[httpx,evm]`;
      codeEl.textContent = buildEndpointPythonSnippet(fullUrl, network);
    } else if (activeLang === "mcp") {
      const packId = Object.hasOwn(PACK_SPECS, activeEp.pack) ? activeEp.pack : "all";
      if (codeLabelEl) codeLabelEl.textContent = `MCP · exactjson_${activeEp.id}`;
      renderJsonTokens(codeEl, buildMcpConfig(packId));
    }
  };

  for (const btn of langButtons) {
    if (!(btn instanceof HTMLButtonElement)) continue;
    btn.addEventListener("click", () => {
      activeLang = btn.dataset.consoleLang || "curl";
      for (const other of langButtons) {
        if (other instanceof HTMLElement) {
          other.setAttribute("aria-pressed", other === btn ? "true" : "false");
        }
      }
      renderSnippet();
    });
  }

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const selectBtn = event.target.closest("[data-docs-select-ep]");
    if (!(selectBtn instanceof HTMLElement)) return;
    const nextId = selectBtn.dataset.docsSelectEp || "";
    const found = byId.get(nextId);
    if (!found) return;

    activeEp = found;
    consoleRoot.dataset.activeEp = found.id;
    for (const card of document.querySelectorAll(".docs-ep-card")) {
      if (card instanceof HTMLElement) {
        card.dataset.activeConsole = card.id === `docs-ep-${found.id}` ? "true" : "false";
      }
    }
    if (probeOutput instanceof HTMLElement) {
      probeOutput.hidden = true;
    }
    renderSnippet();
  });
}

function initWorkbench() {
  const root = document.querySelector("[data-workbench]");
  if (!(root instanceof HTMLElement)) return;
  const spec = readJsonScript("workbench-spec");
  if (!spec || typeof spec.path !== "string") return;

  const baseUrl = SAFE_HTTP_URL_RE.test(spec.baseUrl) ? spec.baseUrl : window.location.origin;
  const network = typeof spec.network === "string" ? spec.network : "eip155:8453";
  const controls = Array.from(root.querySelectorAll("[data-wb-param]"));
  const resetBtn = root.querySelector("[data-wb-reset]");
  const urlPreviewEl = root.querySelector("[data-wb-url-preview]");
  const codeLabelEl = root.querySelector("[data-wb-code-label]");
  const codeEl = document.getElementById("sample-zerokey-cmd");
  const probeBlock = root.querySelector("[data-probe-402]");
  const probeOutput = root.querySelector("[data-probe-output]");
  const langButtons = Array.from(root.querySelectorAll("[data-wb-lang]"));

  let activeLang = "agentcash";

  const buildCurrentPaths = () => {
    const params = new URLSearchParams();
    for (const control of controls) {
      if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement)) continue;
      const name = control.dataset.wbParam || "";
      const val = control.value.trim();
      if (name && val.length > 0) {
        params.set(name, val);
      }
    }
    const qs = params.toString();
    const relPath = qs ? `${spec.path}?${qs}` : spec.path;
    return { relPath, fullUrl: `${baseUrl}${relPath}` };
  };

  const sync = () => {
    const { relPath, fullUrl } = buildCurrentPaths();
    if (urlPreviewEl) urlPreviewEl.textContent = fullUrl;
    if (probeBlock instanceof HTMLElement) {
      probeBlock.dataset.probePath = relPath;
    }
    if (!(codeEl instanceof HTMLElement)) return;

    if (activeLang === "agentcash") {
      if (codeLabelEl) codeLabelEl.textContent = "bash · zero-key live call (AgentCash)";
      codeEl.textContent = `npx agentcash@latest fetch "${fullUrl}"`;
    } else if (activeLang === "curl") {
      if (codeLabelEl) codeLabelEl.textContent = "bash · inspect 402 quote";
      codeEl.textContent = `curl -i "${fullUrl}"`;
    } else if (activeLang === "url") {
      if (codeLabelEl) codeLabelEl.textContent = `GET ${spec.path} · Live x402 URL`;
      codeEl.textContent = fullUrl;
    } else if (activeLang === "ts") {
      if (codeLabelEl) codeLabelEl.textContent = "TypeScript · @x402/fetch";
      codeEl.textContent = buildEndpointTsSnippet(fullUrl, network);
    } else if (activeLang === "py") {
      if (codeLabelEl) codeLabelEl.textContent = "Python · x402[httpx,evm]";
      codeEl.textContent = buildEndpointPythonSnippet(fullUrl, network);
    }
  };

  for (const control of controls) {
    control.addEventListener("input", () => {
      if (probeOutput instanceof HTMLElement) probeOutput.hidden = true;
      sync();
    });
    control.addEventListener("change", () => {
      if (probeOutput instanceof HTMLElement) probeOutput.hidden = true;
      sync();
    });
  }

  if (resetBtn instanceof HTMLButtonElement) {
    resetBtn.addEventListener("click", () => {
      for (const control of controls) {
        if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement) {
          control.value = control.dataset.wbDefault || "";
        }
      }
      if (probeOutput instanceof HTMLElement) probeOutput.hidden = true;
      sync();
    });
  }

  for (const btn of langButtons) {
    if (!(btn instanceof HTMLButtonElement)) continue;
    btn.addEventListener("click", () => {
      activeLang = btn.dataset.wbLang || "agentcash";
      for (const other of langButtons) {
        if (other instanceof HTMLElement) {
          other.setAttribute("aria-pressed", other === btn ? "true" : "false");
        }
      }
      sync();
    });
  }
}

function initPricingCalculator() {
  const root = document.querySelector("[data-pricing-calculator]");
  if (!(root instanceof HTMLElement)) return;

  const slider = document.getElementById("calc-calls-slider");
  const readout = document.getElementById("calc-calls-readout");
  const outExact = document.getElementById("calc-out-exact");
  const outExactSub = document.getElementById("calc-out-exact-sub");
  const outRaw = document.getElementById("calc-out-raw");
  const outRawSub = document.getElementById("calc-out-raw-sub");
  const outSaved = document.getElementById("calc-out-saved");
  if (!(slider instanceof HTMLInputElement)) return;

  const presetBtns = Array.from(root.querySelectorAll("[data-calc-preset]"));
  const priceBtns = Array.from(root.querySelectorAll("[data-calc-price]"));
  const rawKbBtns = Array.from(root.querySelectorAll("[data-calc-raw-kb]"));
  const llmRateBtns = Array.from(root.querySelectorAll("[data-calc-llm-rate]"));

  let dailyCalls = Number(slider.value) || 500;
  let unitPrice = 0.01;
  let rawKb = 430;
  let llmRate = 3;

  const usdFmt = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const intFmt = new Intl.NumberFormat("en-US");

  const update = () => {
    const monthlyCalls = dailyCalls * 30;
    const exactMonthly = monthlyCalls * unitPrice;
    const perThousand = unitPrice * 1000;
    const rawTokensPerCall = Math.round((rawKb * 1024) / 4);
    const exactTokensPerCall = Math.round((2.1 * 1024) / 4);
    const rawMonthly = ((monthlyCalls * rawTokensPerCall) / 1_000_000) * llmRate;
    const exactTokenOverhead = ((monthlyCalls * exactTokensPerCall) / 1_000_000) * llmRate;
    const netSaved = Math.max(0, rawMonthly - exactTokenOverhead - exactMonthly);

    slider.setAttribute("aria-valuetext", `${intFmt.format(dailyCalls)} calls per day`);
    if (readout) readout.textContent = `${intFmt.format(dailyCalls)} / day`;
    if (outExact) outExact.textContent = usdFmt.format(exactMonthly);
    if (outExactSub) {
      outExactSub.textContent = `${intFmt.format(monthlyCalls)} calls/mo · ${usdFmt.format(perThousand)} per 1,000 calls`;
    }
    if (outRaw) outRaw.textContent = usdFmt.format(rawMonthly);
    if (outRawSub) {
      outRawSub.textContent = `~${intFmt.format(rawTokensPerCall)} tokens/call raw`;
    }
    if (outSaved) outSaved.textContent = usdFmt.format(netSaved);

    for (const btn of presetBtns) {
      if (btn instanceof HTMLElement) {
        btn.setAttribute("aria-pressed", Number(btn.dataset.calcPreset) === dailyCalls ? "true" : "false");
      }
    }
  };

  slider.addEventListener("input", () => {
    dailyCalls = Number(slider.value) || 10;
    update();
  });

  for (const btn of presetBtns) {
    if (!(btn instanceof HTMLButtonElement)) continue;
    btn.addEventListener("click", () => {
      dailyCalls = Number(btn.dataset.calcPreset) || 500;
      slider.value = String(dailyCalls);
      update();
    });
  }

  for (const btn of priceBtns) {
    if (!(btn instanceof HTMLButtonElement)) continue;
    btn.addEventListener("click", () => {
      unitPrice = Number(btn.dataset.calcPrice) || 0.01;
      for (const other of priceBtns) {
        if (other instanceof HTMLElement) {
          other.setAttribute("aria-pressed", other === btn ? "true" : "false");
        }
      }
      update();
    });
  }

  for (const btn of rawKbBtns) {
    if (!(btn instanceof HTMLButtonElement)) continue;
    btn.addEventListener("click", () => {
      rawKb = Number(btn.dataset.calcRawKb) || 430;
      for (const other of rawKbBtns) {
        if (other instanceof HTMLElement) {
          other.setAttribute("aria-pressed", other === btn ? "true" : "false");
        }
      }
      update();
    });
  }

  for (const btn of llmRateBtns) {
    if (!(btn instanceof HTMLButtonElement)) continue;
    btn.addEventListener("click", () => {
      llmRate = Number(btn.dataset.calcLlmRate) || 3;
      for (const other of llmRateBtns) {
        if (other instanceof HTMLElement) {
          other.setAttribute("aria-pressed", other === btn ? "true" : "false");
        }
      }
      update();
    });
  }

  update();
}

function initEndpointSearch() {
  const input = document.getElementById("endpoint-search");
  if (!(input instanceof HTMLInputElement)) return;

  const rows = Array.from(document.querySelectorAll("[data-endpoint-row]"));
  const subgroups = Array.from(document.querySelectorAll(".pack-subgroup"));
  const sections = Array.from(document.querySelectorAll("[data-pack-section]"));
  const liveStatus = document.getElementById("endpoint-count-live");
  const allTabRadio = document.getElementById("pack-tab-all");
  const allTabLabel = document.querySelector('label[for="pack-tab-all"]');
  const packRadios = Array.from(document.querySelectorAll('input[name="pack-tab"]'));
  const docTocLinks = Array.from(document.querySelectorAll('.toc-link[href^="#docs-pack-"]'));

  const updatePackCounter = () => {
    if (!liveStatus) return;
    const checkedRadio = packRadios.find((r) => r instanceof HTMLInputElement && r.checked);

    if (checkedRadio instanceof HTMLInputElement && checkedRadio.id === "pack-tab-popular") {
      const popularCount = rows.filter(
        (r) => r instanceof HTMLElement && r.dataset.popular === "true",
      ).length;
      liveStatus.textContent = `${popularCount} popular tools (${rows.length} total)`;
    } else if (checkedRadio instanceof HTMLInputElement && checkedRadio.id !== "pack-tab-all") {
      const packId = checkedRadio.id.replace("pack-tab-", "");
      const packCount = rows.filter(
        (r) => r instanceof HTMLElement && r.dataset.pack === packId,
      ).length;
      const packLabel = Object.hasOwn(PACK_SPECS, packId) ? PACK_SPECS[packId].label : packId;
      liveStatus.textContent = `${packCount} ${packLabel} tools`;
    } else {
      liveStatus.textContent = `${rows.length} live tools`;
    }
  };

  const applyFilter = () => {
    const query = input.value.trim().toLowerCase();
    if (query.length > 0 && allTabRadio instanceof HTMLInputElement && !allTabRadio.checked) {
      allTabRadio.checked = true;
    }

    let visibleCount = 0;
    for (const row of rows) {
      if (!(row instanceof HTMLElement)) continue;
      const haystack = (row.dataset.searchText || "").toLowerCase();
      const matched = query.length === 0 || haystack.includes(query);
      row.hidden = !matched;
      if (matched) visibleCount += 1;
    }

    for (const subgroup of subgroups) {
      if (!(subgroup instanceof HTMLElement)) continue;
      const hasVisibleRow = subgroup.querySelector("[data-endpoint-row]:not([hidden])") !== null;
      subgroup.toggleAttribute("data-empty-filter", !hasVisibleRow);
    }

    for (const section of sections) {
      if (!(section instanceof HTMLElement)) continue;
      const hasVisibleRow = section.querySelector("[data-endpoint-row]:not([hidden])") !== null;
      section.toggleAttribute("data-empty-filter", !hasVisibleRow);
    }

    if (liveStatus) {
      if (query.length === 0) {
        updatePackCounter();
      } else {
        liveStatus.textContent = `${visibleCount} of ${rows.length} matching`;
      }
    }
  };

  input.addEventListener("input", applyFilter);

  if (allTabLabel instanceof HTMLElement) {
    allTabLabel.addEventListener("click", () => {
      if (input.value.length > 0) {
        input.value = "";
        applyFilter();
      }
    });
  }

  for (const radio of packRadios) {
    if (!(radio instanceof HTMLInputElement)) continue;
    radio.addEventListener("change", () => {
      if (input.value.length > 0) {
        input.value = "";
      }
      applyFilter();
    });
  }

  for (const link of docTocLinks) {
    if (!(link instanceof HTMLElement)) continue;
    link.addEventListener("click", () => {
      if (input.value.length > 0) {
        input.value = "";
        applyFilter();
      }
    });
  }
}

function initMobileNav() {
  const navMenu = document.getElementById("site-nav-menu");
  if (!(navMenu instanceof HTMLElement)) return;

  const mq = window.matchMedia("(max-width: 900px)");
  const syncPopoverAttr = () => {
    if (mq.matches) {
      if (!navMenu.hasAttribute("popover")) {
        navMenu.setAttribute("popover", "auto");
      }
    } else {
      if (typeof navMenu.hidePopover === "function") {
        try {
          if (navMenu.matches(":popover-open")) {
            navMenu.hidePopover();
          }
        } catch {
          // Ignore if popover is already dismissed or pseudo-class unsupported
        }
      }
      navMenu.removeAttribute("popover");
    }
  };

  syncPopoverAttr();
  if (typeof mq.addEventListener === "function") {
    mq.addEventListener("change", syncPopoverAttr);
  }

  navMenu.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (!event.target.closest("a[href]")) return;
    if (typeof navMenu.hidePopover === "function") {
      try {
        navMenu.hidePopover();
      } catch {
        // Ignore on desktop where popover attribute is removed
      }
    }
  });
}

initPolarity();
initMobileNav();
initCopyButtons();
initDialogs();
initCommandPalette();
initHeroPlayground();
initToolPreviewDialog();
initSetupGenerator();
initDocsConsole();
initWorkbench();
initLive402Probes();
initHealthProbe();
initPricingCalculator();
initEndpointSearch();
