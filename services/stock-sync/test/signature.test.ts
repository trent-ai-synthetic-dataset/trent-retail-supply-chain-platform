import { describe, expect, it } from "vitest";
import { sign, verifySignature } from "../src/signature.ts";

const secret = "test-secret";
const body = JSON.stringify({ notice_id: "DN-1", lines: [{ sku: "TR-0001", quantity: 2 }] });
const now = Date.UTC(2026, 2, 1, 6, 0, 0);
const ts = String(Math.floor(now / 1000));

describe("verifySignature", () => {
  it("accepts a signature over timestamp.body", () => {
    const result = verifySignature({ secret, signatureHeader: sign(secret, ts, body), timestampHeader: ts, rawBody: body, now });
    expect(result).toEqual({ ok: true });
  });

  it("rejects a tampered body", () => {
    const result = verifySignature({
      secret,
      signatureHeader: sign(secret, ts, body),
      timestampHeader: ts,
      rawBody: body.replace('"quantity":2', '"quantity":200'),
      now,
    });
    expect(result).toEqual({ ok: false, reason: "signature mismatch" });
  });

  it("rejects the wrong secret", () => {
    const result = verifySignature({ secret, signatureHeader: sign("other", ts, body), timestampHeader: ts, rawBody: body, now });
    expect(result.ok).toBe(false);
  });

  it("rejects a stale timestamp even with a valid signature", () => {
    const old = String(Math.floor(now / 1000) - 600);
    const result = verifySignature({ secret, signatureHeader: sign(secret, old, body), timestampHeader: old, rawBody: body, now });
    expect(result).toEqual({ ok: false, reason: "timestamp outside tolerance" });
  });

  it("rejects missing or malformed headers without throwing", () => {
    expect(verifySignature({ secret, signatureHeader: undefined, timestampHeader: ts, rawBody: body, now }).ok).toBe(false);
    expect(verifySignature({ secret, signatureHeader: "sha256=abc", timestampHeader: undefined, rawBody: body, now }).ok).toBe(false);
    expect(verifySignature({ secret, signatureHeader: "sha256=abc", timestampHeader: "yesterday", rawBody: body, now }).ok).toBe(false);
    expect(verifySignature({ secret, signatureHeader: "short", timestampHeader: ts, rawBody: body, now }).ok).toBe(false);
  });
});
