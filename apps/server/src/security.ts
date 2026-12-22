/**
 * Security utilities for the KAISER Render Node.js server:
 * - Salted scrypt password hashing & constant-time verification
 * - Timing-safe SHA-256 token & Telegram webhook secret checks
 * - Signed (HMAC) session tokens that survive restarts, so a device can cache its login
 * - Strict CORS allowlist (never wildcard on authenticated routes)
 * - Per-IP sliding-window rate limiter
 * - Public HTTPS URL guard for Telegram webhook registration
 */

import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scryptCallback);

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!password || !storedHash) return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hexDigest] = parts;
  if (!salt || !hexDigest) return false;
  const expected = Buffer.from(hexDigest, "hex");
  const actual = (await scryptAsync(password, salt, expected.length)) as Buffer;
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export async function timingSafeTokenEquals(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const ha = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(a)));
  const hb = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(b)));
  return timingSafeEqual(ha, hb);
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export interface SessionEntry {
  token: string;
  actor: string;
  expiresAtMs: number;
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly ttlMs: number;
  private readonly maxSessions: number;

  private readonly secret: string | null;
  private readonly revoked = new Map<string, number>();

  /**
   * With a `secret`, tokens are stateless signed values (`ks1.<payload>.<hmac>`): a device that cached
   * its token stays logged in across server restarts until the token expires.
   */
  constructor(ttlMs = 30 * 24 * 60 * 60 * 1000, maxSessions = 100, secret: string | null = null) {
    this.ttlMs = ttlMs;
    this.maxSessions = maxSessions;
    this.secret = secret;
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.secret ?? "").update(payload).digest("base64url");
  }

  create(actor = "admin"): SessionEntry {
    this.prune();
    if (this.secret) {
      const expiresAtMs = Date.now() + this.ttlMs;
      const payload = Buffer.from(JSON.stringify({ a: actor, e: expiresAtMs, n: generateOpaqueToken(8) })).toString("base64url");
      return { token: `ks1.${payload}.${this.sign(payload)}`, actor, expiresAtMs };
    }
    if (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) this.sessions.delete(oldestKey);
    }
    const entry: SessionEntry = {
      token: generateOpaqueToken(32),
      actor,
      expiresAtMs: Date.now() + this.ttlMs,
    };
    this.sessions.set(entry.token, entry);
    return entry;
  }

  async verify(token: string): Promise<SessionEntry | null> {
    if (!token) return null;
    this.prune();
    if (this.secret && token.startsWith("ks1.")) {
      const [, payload, sig] = token.split(".");
      if (!payload || !sig || this.revoked.has(token)) return null;
      const expected = this.sign(payload);
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
      try {
        const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as { a?: string; e?: number };
        if (typeof data.e !== "number" || data.e <= Date.now()) return null;
        return { token, actor: String(data.a ?? "admin"), expiresAtMs: data.e };
      } catch {
        return null;
      }
    }
    const direct = this.sessions.get(token);
    if (!direct) return null;
    const match = await timingSafeTokenEquals(token, direct.token);
    return match ? direct : null;
  }

  revoke(token: string): boolean {
    if (this.secret && token.startsWith("ks1.")) {
      this.revoked.set(token, Date.now());
      if (this.revoked.size > 1000) {
        const oldest = this.revoked.keys().next().value;
        if (oldest !== undefined) this.revoked.delete(oldest);
      }
      return true;
    }
    return this.sessions.delete(token);
  }

  private prune(nowMs = Date.now()): void {
    for (const [k, v] of this.sessions.entries()) {
      if (v.expiresAtMs <= nowMs) this.sessions.delete(k);
    }
  }
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests = 120, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  allow(key: string, nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.maxRequests) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    this.hits.set(key, recent);
    return true;
  }
}

export function isAllowedPublicHttpsUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host === "0.0.0.0" || host === "::1") return false;
  if (host.endsWith(".local") || host.endsWith(".internal")) return false;
  // Block IPv4 loopback, private, and link-local ranges
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
  }
  return true;
}

export function buildSecurityHeaders(origin?: string, allowedOrigin?: string, puterPage = false): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": puterPage
      ? "default-src 'self'; script-src 'self' https://js.puter.com; style-src 'self' 'unsafe-inline'; connect-src 'self' https://*.puter.com wss://*.puter.com; frame-src https://puter.com https://*.puter.com; img-src 'self' data: https:; frame-ancestors 'none'; base-uri 'self'"
      : "default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; connect-src 'self' https://accounts.google.com/gsi/; frame-src https://accounts.google.com/gsi/; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'",
    Vary: "Origin",
  };
  const allowed = (allowedOrigin ?? "").trim();
  if (allowed && origin && origin === allowed) {
    headers["Access-Control-Allow-Origin"] = allowed;
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Max-Age"] = "600";
  }
  return headers;
}
