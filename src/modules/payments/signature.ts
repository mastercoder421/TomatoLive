import crypto from 'node:crypto';
import type { Clock } from '../common/clock.js';
import { AppError } from '../common/errors.js';

export interface ParsedSignatureHeader {
  timestamp: number;
  signatureHex: string;
}

/**
 * Parses header format: X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>
 */
export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || headerValue.trim().length === 0) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  }

  let timestampStr: string | undefined;
  let signatureHex: string | undefined;

  for (const part of headerValue.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') signatureHex = val;
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid timestamp in X-Signature header');
  }
  if (!signatureHex || !/^[0-9a-fA-F]{64}$/.test(signatureHex)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid v1 signature in X-Signature header');
  }

  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Timestamp out of range in X-Signature header');
  }

  return { timestamp, signatureHex: signatureHex.toLowerCase() };
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number,
  rawBody: Buffer,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');
}

export function buildSignatureHeader(
  secret: string,
  timestamp: number,
  rawBody: Buffer,
): string {
  const v1 = computeWebhookSignature(secret, timestamp, rawBody);
  return `t=${timestamp},v1=${v1}`;
}

export interface VerifyWebhookOptions {
  secret: string;
  headerValue: string | undefined;
  rawBody: Buffer;
  replayWindowSeconds: number;
  clock: Clock;
}

/**
 * Verifies HMAC-SHA256 using crypto.timingSafeEqual against the exact raw bytes,
 * then enforces the replay window (rejecting stale or far-future timestamps with 400).
 */
export function verifyWebhookSignature(options: VerifyWebhookOptions): ParsedSignatureHeader {
  const parsed = parseSignatureHeader(options.headerValue);
  const expectedHex = computeWebhookSignature(options.secret, parsed.timestamp, options.rawBody);

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(parsed.signatureHex, 'hex');

  if (
    expectedBuf.length !== receivedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, receivedBuf)
  ) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  }

  const nowSeconds = Math.floor(options.clock.now().getTime() / 1000);
  const ageSeconds = Math.abs(nowSeconds - parsed.timestamp);
  if (ageSeconds > options.replayWindowSeconds) {
    throw new AppError(400, 'STALE_TIMESTAMP', 'Webhook timestamp is outside the replay window', {
      timestamp: parsed.timestamp,
      now: nowSeconds,
      max_skew_seconds: options.replayWindowSeconds,
    });
  }

  return parsed;
}
