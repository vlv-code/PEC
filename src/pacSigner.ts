import crypto from "node:crypto";
import { timingSafeEqualString } from "./middleware/security.js";

/**
 * AUDIT-SEC-VERDICT (b): PAC URLs carry proxyId and instanceId alongside
 * profileId. proxyId selects which proxy node the PAC script exposes and
 * instanceId drives the revocation/AD kill-switch gate in renderPacForInstance
 * - leaving either out of the HMAC let a holder of any valid signed URL retarget
 * the node or swap identities. The signature now covers every delivered
 * parameter; generation (credsRoutes /api/sync) and verification (/proxy.pac)
 * use the same canonical string.
 */
export interface PacUrlParams {
  proxyId?: string;
  instanceId?: string;
}

function canonicalPacData(profileId: string, exp: number, params?: PacUrlParams): string {
  const proxyId = params?.proxyId ?? "";
  const instanceId = params?.instanceId ?? "";
  // Legacy byte-format preserved for profile-only signatures (existing fleet
  // artifacts / tests); the extended form only kicks in when extras are present.
  if (!proxyId && !instanceId) {
    return `${profileId}.${exp}`;
  }
  return `${profileId}|${proxyId}|${instanceId}|${exp}`;
}

export function signPacUrlParams(
  profileId: string,
  secret: string,
  expiresInSec: number = 86400,
  params?: PacUrlParams
): { exp: number; sig: string } {
  const exp = Math.floor(Date.now() / 1000) + expiresInSec;
  const sig = crypto.createHmac("sha256", secret).update(canonicalPacData(profileId, exp, params)).digest("hex");
  return { exp, sig };
}

export function verifyPacUrlParams(
  profileId: string,
  expStr: string,
  sig: string,
  secret: string,
  params?: PacUrlParams
): { valid: boolean; reason?: string } {
  if (!expStr || !sig) {
    return { valid: false, reason: "MISSING_SIGNATURE_OR_EXPIRY" };
  }
  const exp = parseInt(expStr, 10);
  if (isNaN(exp)) {
    return { valid: false, reason: "INVALID_EXPIRATION" };
  }
  const now = Math.floor(Date.now() / 1000);
  if (now > exp) {
    return { valid: false, reason: "EXPIRED" };
  }
  const expectedSig = crypto.createHmac("sha256", secret).update(canonicalPacData(profileId, exp, params)).digest("hex");
  if (!timingSafeEqualString(sig, expectedSig)) {
    return { valid: false, reason: "INVALID_SIGNATURE" };
  }
  return { valid: true };
}

/**
 * AUDIT-SEC-VERDICT (b): fail-fast guard mirroring the token-parity startup
 * check in server.ts. PAC_REQUIRE_SIGNATURE=true without an explicit
 * PAC_SIGNING_SECRET silently degrades the HMAC key to the fleet token, which
 * ships inside the public CRX artifact - the "required" signature would be
 * forgeable by anyone, making the mode security theater.
 */
export function assertPacSignatureEnv(env: NodeJS.ProcessEnv = process.env): void {
  const required = env.PAC_REQUIRE_SIGNATURE === "1" || env.PAC_REQUIRE_SIGNATURE === "true";
  const secret = typeof env.PAC_SIGNING_SECRET === "string" ? env.PAC_SIGNING_SECRET.trim() : "";
  if (required && !secret) {
    throw new Error(
      "PAC_REQUIRE_SIGNATURE=true requires PAC_SIGNING_SECRET - degrading the HMAC key to the public fleet token makes PAC signatures forgeable"
    );
  }
}
