import { test } from "node:test";
import assert from "node:assert/strict";
import { configure } from "./set-webhook.mjs";

const env = { BOT_TOKEN: "fixture", BOT_USERNAME: "@fixture_bot", WORKER_URL: "https://worker.invalid",
    WEBHOOK_SECRET: "test-only-".repeat(4) };

function fixture({ username = "fixture_bot", url = "", ready = true } = {}) {
    const calls = [];
    async function http(endpoint, options) {
        if (endpoint === env.WORKER_URL + "/telegram") {
            calls.push("probe");
            assert.equal(options.headers["X-Telegram-Bot-Api-Secret-Token"], env.WEBHOOK_SECRET);
            assert.deepEqual(JSON.parse(options.body), {});
            return new Response(ready ? "ok" : null, { status: ready ? 200 : 403 });
        }
        const method = endpoint.split("/").at(-1);
        calls.push(method);
        if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username } });
        if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url, pending_update_count: 0 } });
        assert.equal(method, "setWebhook");
        assert.deepEqual(JSON.parse(options.body), { url: env.WORKER_URL + "/telegram",
            secret_token: env.WEBHOOK_SECRET, max_connections: 1, allowed_updates: ["message", "callback_query"] });
        return Response.json({ ok: true, result: true });
    }
    return { http, calls };
}
test("status checks bot identity and registration without writes", async () => {
    const {http, calls} = fixture();
    assert.match(await configure("--status", env, http), /ещё не зарегистрирован/);
    assert.deepEqual(calls, ["getMe", "getWebhookInfo"]);
});
test("setup rejects the wrong bot, occupied webhook and unreachable Worker", async () => {
    for (const options of [{username:"another_bot"}, {url:"https://other.invalid/telegram"}, {ready:false}]) {
        const {http, calls} = fixture(options);
        await assert.rejects(configure("--apply", env, http));
        assert.ok(!calls.includes("setWebhook"));
    }
});
test("setup registers only after a successful authenticated probe", async () => {
    const {http,calls} = fixture();
    await configure("--apply", env, http);
    assert.deepEqual(calls, ["getMe", "getWebhookInfo", "probe", "setWebhook"]);
});
