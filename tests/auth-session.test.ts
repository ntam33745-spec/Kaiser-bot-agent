import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { SessionStore } from "../apps/server/src/security.ts";
import { createKaiserServer } from "../apps/server/src/app.ts";

const MASTER = "kaiser-test-master-encryption-secret-32b";

test("Signed sessions survive a restart, reject tampering/expiry, and can be revoked", async () => {
  const a = new SessionStore(undefined, 100, MASTER);
  const sess = a.create("google:me@example.com");
  const b = new SessionStore(undefined, 100, MASTER); // simulated server restart
  assert.equal((await b.verify(sess.token))?.actor, "google:me@example.com");
  assert.equal(await new SessionStore(undefined, 100, "another-secret-another-secret-123").verify(sess.token), null);
  const [h, payload, sig] = sess.token.split(".");
  const forged = Buffer.from(JSON.stringify({ a: "admin", e: Date.now() + 1e9, n: "x" })).toString("base64url");
  assert.equal(await b.verify(`${h}.${forged}.${sig}`), null);
  assert.equal(await new SessionStore(-1000, 100, MASTER).verify(new SessionStore(-1000, 100, MASTER).create().token), null);
  b.revoke(sess.token);
  assert.equal(await b.verify(sess.token), null);
  assert.ok(payload);
});

test("Google sign-in: allowlisted verified email gets a cached session; others are denied", async () => {
  const CLIENT = "123-abc.apps.googleusercontent.com";
  const tokeninfo: Record<string, Record<string, string>> = {
    good: { aud: CLIENT, iss: "https://accounts.google.com", email: "Owner@Example.com", email_verified: "true", exp: String(Math.floor(Date.now() / 1000) + 600) },
    stranger: { aud: CLIENT, iss: "https://accounts.google.com", email: "x@example.com", email_verified: "true", exp: String(Math.floor(Date.now() / 1000) + 600) },
    wrongaud: { aud: "other", iss: "https://accounts.google.com", email: "owner@example.com", email_verified: "true", exp: String(Math.floor(Date.now() / 1000) + 600) },
  };
  const mockFetch: typeof fetch = async (input) => {
    const id = new URL(String(input)).searchParams.get("id_token") ?? "";
    return tokeninfo[id] ? new Response(JSON.stringify(tokeninfo[id]), { status: 200 }) : new Response("{}", { status: 400 });
  };
  const env = { KAISER_MASTER_ENCRYPTION_KEY: MASTER, GOOGLE_CLIENT_ID: CLIENT, KAISER_ALLOWED_GOOGLE_EMAILS: "owner@example.com" };
  const opts = { env, dashboardDir: resolve(process.cwd(), "apps/dashboard"), fetchImpl: mockFetch };
  const inst = await createKaiserServer(opts);
  const base = `http://127.0.0.1:${await inst.start(0)}`;
  const post = (credential: string) => fetch(`${base}/api/auth/google`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential }) });
  try {
    const status = (await (await fetch(`${base}/api/auth/status`)).json()) as { googleEnabled: boolean; googleClientId: string };
    assert.equal(status.googleEnabled, true);
    assert.equal(status.googleClientId, CLIENT);
    assert.equal((await post("stranger")).status, 401);
    assert.equal((await post("wrongaud")).status, 401);
    assert.equal((await post("garbage")).status, 401);
    const ok = await post("good");
    assert.equal(ok.status, 200);
    const { token } = (await ok.json()) as { token: string };
    const me = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(me.status, 200);
    assert.equal((await fetch(`${base}/api/overview`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/auth/me`)).status, 401);
    // restart the server: the device's cached token must still work
    await inst.close();
    const inst2 = await createKaiserServer(opts);
    const base2 = `http://127.0.0.1:${await inst2.start(0)}`;
    try {
      assert.equal((await fetch(`${base2}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    } finally {
      await inst2.close();
    }
  } finally {
    await inst.close().catch(() => undefined);
  }
});

test("Google sign-in is off without an email allowlist", async () => {
  const inst = await createKaiserServer({ env: { KAISER_MASTER_ENCRYPTION_KEY: MASTER, GOOGLE_CLIENT_ID: "x" }, dashboardDir: resolve(process.cwd(), "apps/dashboard") });
  const base = `http://127.0.0.1:${await inst.start(0)}`;
  try {
    const status = (await (await fetch(`${base}/api/auth/status`)).json()) as { googleEnabled: boolean };
    assert.equal(status.googleEnabled, false);
    assert.equal((await fetch(`${base}/api/auth/google`, { method: "POST", body: "{}" })).status, 404);
  } finally {
    await inst.close();
  }
});
