import { validateSafeEndpointUrlAsync, createSsrfPinnedFetch } from "./rotate.js";

/**
 * AUDIT-SSRF-EXTRACT: single SSRF-validated fetch point for remote geodata.
 * Composes the security chain validateSafeEndpointUrlAsync -> createSsrfPinnedFetch
 * (AUDIT-SEC-2 DNS pinning) -> redirect refusal -> body size cap, which the
 * routing layer previously copy-pasted three times (import-url / refresh /
 * resolve-layer). The decode point itself (isPrivateOrLoopbackHost with the
 * NAT64 + reserved-range decoding) stays in rotate.ts next to the validators;
 * this module only orchestrates it, so every future SSRF-sensitive fetch goes
 * through one place instead of re-deriving the chain.
 *
 * Placement rationale: rotate.ts owns the rotation/3x-ui domain and the SSRF
 * validators; the streaming body-cap reader is a transport concern, so the
 * composition lives here rather than bloating either module.
 */

export interface SsrfValidatedFetchOptions {
  /** Transport-failure label, e.g. "Failed to fetch URL" / "Failed to refresh URL". */
  fetchErrorLabel?: string;
  /** Hard cap on the response body in bytes (default 20 MB, geodata import cap). */
  maxSizeBytes?: number;
  /** Request timeout in milliseconds (default 10 000). */
  timeoutMs?: number;
  /** Forwarded to createSsrfPinnedFetch (panel-level TLS exception). */
  insecureTls?: boolean;
}

export type SsrfValidatedFetchResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; error: string };

const DEFAULT_MAX_SIZE_BYTES = 20 * 1024 * 1024; // 20MB
const DEFAULT_TIMEOUT_MS = 10000;

async function downloadBodyWithLimit(response: globalThis.Response, maxSize: number): Promise<Buffer> {
  const clHeader = response.headers.get("content-length");
  if (clHeader) {
    const cl = parseInt(clHeader, 10);
    if (!isNaN(cl) && cl > maxSize) {
      throw new Error(`Downloaded file exceeds limit of ${Math.round(maxSize / (1024 * 1024))}MB`);
    }
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const ab = await response.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > maxSize) {
      throw new Error(`Downloaded file exceeds limit of ${Math.round(maxSize / (1024 * 1024))}MB`);
    }
    return buf;
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.length;
      if (totalBytes > maxSize) {
        try { reader.cancel(); } catch {}
        throw new Error(`Downloaded file exceeds limit of ${Math.round(maxSize / (1024 * 1024))}MB`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Validate, pin and fetch a remote URL, returning the body buffer or the
 * exact error message the caller should surface (HTTP 400 text preserved
 * byte-identical to the pre-extract call sites).
 */
export async function fetchSsrfValidatedUrl(
  rawUrl: string,
  opts: SsrfValidatedFetchOptions = {}
): Promise<SsrfValidatedFetchResult> {
  const label = opts.fetchErrorLabel || "Failed to fetch URL";
  const url = String(rawUrl || "").trim();

  const safeCheck = await validateSafeEndpointUrlAsync(url);
  if (!safeCheck.valid) {
    return { ok: false, error: "SSRF validation failed: target is forbidden" };
  }

  // AUDIT-SEC-2: pin the connection to the DNS-verified addresses so a
  // rebinding record flipped after validation cannot redirect this fetch.
  const plan = await createSsrfPinnedFetch(
    url,
    opts.insecureTls !== undefined ? { insecureTls: opts.insecureTls } : undefined
  );
  if (!plan.valid) {
    return { ok: false, error: "SSRF validation failed: target is forbidden" };
  }

  try {
    let response: globalThis.Response;
    try {
      response = await plan.fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (fetchErr: any) {
      return { ok: false, error: `${label}: ${fetchErr?.message || fetchErr}` };
    }

    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return { ok: false, error: "HTTP redirects are forbidden for security reasons" };
    }

    if (!response.ok) {
      return { ok: false, error: `Remote server returned HTTP ${response.status}` };
    }

    return { ok: true, buffer: await downloadBodyWithLimit(response, opts.maxSizeBytes ?? DEFAULT_MAX_SIZE_BYTES) };
  } finally {
    plan.close();
  }
}