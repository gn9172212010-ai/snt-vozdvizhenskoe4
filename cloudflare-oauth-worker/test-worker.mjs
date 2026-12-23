import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker, { OAuthStateStore } from "./worker.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

class SqlMock {
  rows = new Map();
  exec(query, ...args) {
    if (query.startsWith("CREATE TABLE")) return [];
    if (query.startsWith("INSERT INTO oauth_states")) {
      const [state, bindingHash, verifier, expiresAt] = args;
      if (this.rows.has(state)) throw new Error("duplicate");
      this.rows.set(state, { bindingHash, verifier, expiresAt });
      return [];
    }
    if (query.startsWith("DELETE FROM oauth_states")) {
      const [state, bindingHash, now] = args;
      const row = this.rows.get(state);
      if (!row || row.bindingHash !== bindingHash || row.expiresAt <= now) return [];
      this.rows.delete(state);
      return [{ verifier: row.verifier }];
    }
    throw new Error("Unexpected SQL in test stub");
  }
}

class StateNamespace {
  objects = new Map();
  idFromName(name) { return name; }
  get(id) {
    if (!this.objects.has(id)) {
      const sql = new SqlMock();
      const durableObject = new OAuthStateStore({ storage: { sql } });
      this.objects.set(id, durableObject);
    }
    return { fetch: (url, init) => this.objects.get(id).fetch(new Request(url, init)) };
  }
}

const env = {
  EDITOR_ORIGIN: "https://gn9172212010-ai.github.io",
  GITHUB_CLIENT_ID: "stub-client-id",
  GITHUB_CLIENT_SECRET: "stub-client-secret",
  AUTH_STATES: new StateNamespace()
};
let tokenExchanges = 0;
let rejectTokenExchange = false;
globalThis.fetch = async (input, init) => {
  assert.equal(String(input), "https://github.com/login/oauth/access_token");
  tokenExchanges++;
  const body = JSON.parse(init.body);
  assert.equal(body.client_id, env.GITHUB_CLIENT_ID);
  assert.equal(body.client_secret, env.GITHUB_CLIENT_SECRET);
  assert.equal(body.redirect_uri, "https://worker.example/callback");
  assert.ok(body.code_verifier);
  if (rejectTokenExchange) return Response.json({ error: "bad_verification_code", error_description: "stub secret detail" }, { status: 200 });
  return Response.json({ access_token: "stub-token-do-not-print", token_type: "bearer" });
};

const authRequest = () => worker.fetch(new Request("https://worker.example/auth?provider=github&site_id=gn9172212010-ai.github.io&scope=repo"), env);
const callback = (authorizeUrl, cookie, code = "stub-code") => {
  const url = new URL("https://worker.example/callback");
  url.searchParams.set("state", authorizeUrl.searchParams.get("state"));
  if (code) url.searchParams.set("code", code);
  return worker.fetch(new Request(url, { headers: cookie ? { Cookie: cookie } : {} }), env);
};

const wrongSite = await worker.fetch(new Request("https://worker.example/auth?site_id=attacker.example"), env);
assert.equal(wrongSite.status, 400);
const auth = await authRequest();
assert.equal(auth.status, 302);
const authorizeUrl = new URL(auth.headers.get("Location"));
assert.equal(authorizeUrl.searchParams.get("scope"), "public_repo");
assert.equal(authorizeUrl.searchParams.get("state").length, 43);
assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
assert.ok(authorizeUrl.searchParams.get("code_challenge"));
const setCookie = auth.headers.get("Set-Cookie");
assert.match(setCookie, /HttpOnly; SameSite=Lax; Max-Age=300/);
const cookie = setCookie.split(";")[0];

const missingCookie = await callback(authorizeUrl, "");
assert.match(await missingCookie.text(), /Authorization failed/);
assert.equal(tokenExchanges, 0);
const wrongBrowser = await callback(authorizeUrl, `${cookie.split("=")[0]}=wrong-browser-binding`);
assert.match(await wrongBrowser.text(), /Authorization failed/);
assert.equal(tokenExchanges, 0);

const success = await callback(authorizeUrl, cookie);
const successHtml = await success.text();
assert.match(successHtml, /authorization:github:success/);
assert.match(successHtml, /event\.source!==opener/);
assert.match(successHtml, /event\.origin!==origin/);
assert.match(success.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
assert.equal(success.headers.get("Cache-Control"), "no-store");
assert.equal(tokenExchanges, 1);
const replay = await callback(authorizeUrl, cookie);
assert.match(await replay.text(), /Authorization failed/);
assert.equal(tokenExchanges, 1);

const authRejected = await authRequest();
const rejectedUrl = new URL(authRejected.headers.get("Location"));
const rejectedCookie = authRejected.headers.get("Set-Cookie").split(";")[0];
rejectTokenExchange = true;
const rejected = await callback(rejectedUrl, rejectedCookie);
const rejectedHtml = await rejected.text();
assert.match(rejectedHtml, /authorization:github:error/);
assert.doesNotMatch(rejectedHtml, /stub secret detail|stub-client-secret|bad_verification_code/);
assert.equal(tokenExchanges, 2);

console.log("OAuth worker stub checks passed: scope, PKCE, origin gate, browser binding, one-time state, sanitized rejection.");
