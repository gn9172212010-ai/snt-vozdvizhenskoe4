const STATE_TTL_SECONDS = 300;
const STATE_TTL_MS = STATE_TTL_SECONDS * 1000;
const STATE_COOKIE_PREFIX = "__Host-oauth_";
const CALLBACK_FAILURE = "authorization:github:error:{\"message\":\"Authorization failed. Please close this window and try again.\"}";

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (request.method !== "GET") return new Response("Method not allowed.", { status: 405 });

        try {
            if (url.pathname === "/auth") return await handleAuth(url, env);
            if (url.pathname === "/callback") return await handleCallback(request, url, env);
        } catch {
            return new Response("Authorization failed.", { status: 500, headers: { "Cache-Control": "no-store" } });
        }
        return new Response("Not found.", { status: 404 });
    }
};

async function handleAuth(url, env) {
    const editorOrigin = getEditorOrigin(env);
    const editor = new URL(editorOrigin);
    const siteId = url.searchParams.get("site_id");
    if (siteId && siteId.toLowerCase() !== editor.hostname.toLowerCase()) {
        return new Response("Authorization failed.", { status: 400 });
    }
    if (!env.GITHUB_CLIENT_ID || !env.AUTH_STATES) {
        return new Response("Authorization is not configured.", { status: 503 });
    }

    const state = randomToken(32);
    const browserBinding = randomToken(32);
    const verifier = randomToken(32);
    const bindingHash = await sha256(browserBinding);
    const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const stored = await stateObject(env.AUTH_STATES, state).fetch("https://state.internal/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bindingHash, verifier, expiresAt: Date.now() + STATE_TTL_MS })
    });
    if (!stored.ok) return new Response("Authorization is not available.", { status: 503 });

    const callbackUri = `${url.origin}/callback`;
    const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
    authorizeUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    authorizeUrl.searchParams.set("scope", "public_repo");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("redirect_uri", callbackUri);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");

    return new Response(null, {
        status: 302,
        headers: {
            Location: authorizeUrl.toString(),
            "Set-Cookie": `${cookieName(state)}=${browserBinding}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${STATE_TTL_SECONDS}`,
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer"
        }
    });
}

async function handleCallback(request, url, env) {
    const editorOrigin = getEditorOrigin(env);
    const state = url.searchParams.get("state") || "";
    let responseCookie = "";
    let verifier = null;

    if (isToken(state)) {
        responseCookie = `${cookieName(state)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
        const browserBinding = getCookieValue(request.headers.get("Cookie"), cookieName(state));
        if (browserBinding && env.AUTH_STATES) {
            const result = await stateObject(env.AUTH_STATES, state).fetch("https://state.internal/consume", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ bindingHash: await sha256(browserBinding) })
            });
            if (result.ok) verifier = (await result.json()).verifier;
        }
    }

    if (verifier && url.searchParams.has("code") && env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
        try {
            const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({
                    client_id: env.GITHUB_CLIENT_ID,
                    client_secret: env.GITHUB_CLIENT_SECRET,
                    code: url.searchParams.get("code"),
                    redirect_uri: `${url.origin}/callback`,
                    code_verifier: verifier
                })
            });
            const tokenData = await tokenResponse.json();
            if (tokenResponse.ok && tokenData.access_token && !tokenData.error) {
                const payload = `authorization:github:success:${JSON.stringify({ token: tokenData.access_token, provider: "github" })}`;
                return htmlResponse(payload, editorOrigin, responseCookie);
            }
        } catch {
            // Return one generic protocol error; provider details and credentials stay server-side.
        }
    }

    return htmlResponse(CALLBACK_FAILURE, editorOrigin, responseCookie);
}

function stateObject(namespace, state) {
    const id = namespace.idFromName(state);
    return namespace.get(id);
}

function cookieName(state) {
    return `${STATE_COOKIE_PREFIX}${state}`;
}

function getCookieValue(header, name) {
    for (const part of (header || "").split(";")) {
        const separator = part.indexOf("=");
        if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
        return part.slice(separator + 1).trim();
    }
    return "";
}

function getEditorOrigin(env) {
    const value = env.EDITOR_ORIGIN;
    if (!value) throw new Error("Missing configuration");
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.username || parsed.password) {
        throw new Error("Invalid configuration");
    }
    return parsed.origin;
}

function isToken(value) {
    return /^[A-Za-z0-9_-]{43}$/.test(value);
}

function randomToken(byteLength) {
    const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
    return base64Url(bytes);
}

function base64Url(bytes) {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256(value) {
    return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

function htmlResponse(message, editorOrigin, clearCookie = "", status = 200) {
    const nonce = randomToken(18);
    const safeMessage = JSON.stringify(message).replace(/[<>&\u2028\u2029]/g, character => ({
        "<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "\u2028": "\\u2028", "\u2029": "\\u2029"
    })[character]);
    const safeOrigin = JSON.stringify(editorOrigin);
    const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>GitHub authorization</title><body><p>Authorization ${message.startsWith("authorization:github:success:") ? "complete" : "failed"}. You may close this window.</p><script nonce="${nonce}">
(function(){
  var origin=${safeOrigin};
  var payload=${safeMessage};
  var opener=window.opener;
  if(!opener){return;}
  function receiveMessage(event){
    if(event.source!==opener||event.origin!==origin||event.data!=="authorizing:github"){return;}
    window.removeEventListener("message",receiveMessage,false);
    opener.postMessage(payload,origin);
  }
  window.addEventListener("message",receiveMessage,false);
  opener.postMessage("authorizing:github",origin);
})();
</script></body></html>`;
    const headers = new Headers({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff"
    });
    if (clearCookie) headers.append("Set-Cookie", clearCookie);
    return new Response(html, { status, headers });
}

export class OAuthStateStore {
    constructor(ctx) {
        this.ctx = ctx;
        this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, binding_hash TEXT NOT NULL, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL)");
    }

    async fetch(request) {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const url = new URL(request.url);
        const data = await request.json();
        if (url.pathname === "/create") {
            if (typeof data.bindingHash !== "string" || typeof data.verifier !== "string" || !Number.isSafeInteger(data.expiresAt)) {
                return new Response(null, { status: 400 });
            }
            this.ctx.storage.sql.exec(
                "INSERT INTO oauth_states (state, binding_hash, verifier, expires_at) VALUES (?, ?, ?, ?)",
                "only", data.bindingHash, data.verifier, data.expiresAt
            );
            return new Response(null, { status: 201 });
        }
        if (url.pathname === "/consume") {
            if (typeof data.bindingHash !== "string") return new Response(null, { status: 400 });
            const rows = [...this.ctx.storage.sql.exec(
                "DELETE FROM oauth_states WHERE state = ? AND binding_hash = ? AND expires_at > ? RETURNING verifier",
                "only", data.bindingHash, Date.now()
            )];
            return Response.json({ verifier: rows[0]?.verifier || null });
        }
        return new Response(null, { status: 404 });
    }
}
