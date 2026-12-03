import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-depot-signature";
export const TIMESTAMP_HEADER = "x-depot-timestamp";

/** Depot WMS signs `${timestamp}.${rawBody}` with the shared secret. */
export function sign(secret: string, timestamp: string, rawBody: string): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `sha256=${digest}`;
}

export interface VerifyInput {
  secret: string;
  signatureHeader: string | undefined;
  timestampHeader: string | undefined;
  rawBody: string;
  now?: number;
  toleranceSeconds?: number;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

export function verifySignature(input: VerifyInput): VerifyResult {
  const { signatureHeader, timestampHeader, rawBody, secret } = input;
  if (!signatureHeader) return { ok: false, reason: "missing signature header" };
  if (!timestampHeader) return { ok: false, reason: "missing timestamp header" };

  const timestamp = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(timestamp)) return { ok: false, reason: "timestamp is not a unix time" };
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  const tolerance = input.toleranceSeconds ?? 300;
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return { ok: false, reason: "timestamp outside tolerance" };
  }

  const expected = Buffer.from(sign(secret, timestampHeader, rawBody));
  const given = Buffer.from(signatureHeader.trim());
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: "signature mismatch" };
  }
  return { ok: true };
}
