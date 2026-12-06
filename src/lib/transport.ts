import type { RequestTransport } from "../types";

const internalMcpRequests = new WeakMap<Request, Request | null>();

/**
 * Tags an internally dispatched Request created by POST /mcp so telemetryMiddleware
 * records transport = "mcp" without trusting any client-supplied HTTP header,
 * and links the outer Worker Request so coarse edge metadata (such as `cf.country`)
 * remains available without reading client-forged headers.
 */
export function markMcpInternalRequest(req: Request, outerReq?: Request): Request {
  internalMcpRequests.set(req, outerReq ?? null);
  return req;
}

export function getMcpOuterRequest(req: Request): Request | null {
  return internalMcpRequests.get(req) ?? null;
}

export function detectRequestTransport(req: Request): RequestTransport {
  return internalMcpRequests.has(req) ? "mcp" : "http";
}

/**
 * Checks whether the direct HTTP client or the outer Streamable HTTP /mcp
 * request has aborted/disconnected.
 */
export function isClientDisconnected(req: Request): boolean {
  if (req.signal?.aborted) {
    return true;
  }
  const outer = internalMcpRequests.get(req);
  return Boolean(outer?.signal?.aborted);
}
