import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import worker, { Editor } from "./worker.js";
import { services, photoLimit } from "./services.js";

const chat = { type: "private", id: 101 };
const msg = (text, extra = {}) => ({ message: { chat, from: { id: 101 }, text, ...extra } });
const click = data => ({ callback_query: { message: { chat }, from: { id: 101 }, id: "button", data } });

function setup(postBranch) {
    const sent = [], commits = new Map();
    let state, sequence = 0, failReceipt = false;
    const storage = {
        get: async () => structuredClone(state), put: async (_, next) => { state = structuredClone(next); },
        setAlarm: async () => {}, deleteAll: async () => { state = null; }
    };
    // Synthetic JPEG generated specifically for these tests.
    const jpeg = Buffer.from(JPEG, "base64");
    const env = { EDITOR_IDS: "101", WEBHOOK_SECRET: "test-secret", BRANCH: "editor-staging",
        REPOSITORY: "example/test", BOT_TOKEN: "fake", GITHUB_TOKEN: "fake", POST_BRANCH: postBranch };
    const editor = new Editor({ storage }, env);
    editor.api = services(env, async (url, options) => {
        if (url.startsWith("https://api.github.com/repos/example/test/contents/src/data/posts/")) {
            const path = new URL(url).pathname;
            if (options.method !== "PUT") {
                assert.equal(new URL(url).searchParams.get("ref"), postBranch || env.BRANCH);
                return Response.json({ content: commits.get(path) });
            }
            const data = JSON.parse(options.body);
            assert.equal(data.branch, postBranch || env.BRANCH);
            if (commits.has(path)) return new Response(null, { status: 422 });
            commits.set(path, data.content);
            return new Response(null, { status: 201 });
        }
        if (url === "https://api.telegram.org/file/botfake/photos/test.jpg") return new Response(jpeg);
        assert.ok(url.startsWith("https://api.telegram.org/botfake/"));
        const method = url.split("/").at(-1), body = JSON.parse(options.body);
        if (failReceipt && body.text?.startsWith("Материал записан")) {
            failReceipt = false;
            throw Error("synthetic delivery failure");
        }
        sent.push({ method, ...body });
        const result = method === "getFile" ? { file_path: "photos/test.jpg", file_size: jpeg.length } : true;
        return Response.json({ ok: true, result });
    });
    env.EDITORS = { idFromName: id => id, get(id) {
        assert.equal(id, String(chat.id));
        return { fetch: (url, options) => editor.fetch(new Request(url, options)) };
    } };
    async function deliver(payload, secret = env.WEBHOOK_SECRET, id = ++sequence) {
        return worker.fetch(new Request("https://worker.test/telegram", {
            method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
            body: JSON.stringify({ update_id: id, ...payload })
        }), env);
    }
    return { deliver, sent, commits, failReceipt: () => { failReceipt = true; },
        button: (row = 0, col = 0) => sent.at(-1).reply_markup.inline_keyboard[row][col].callback_data,
        expireDraft: () => { state.draft.created -= 86400001; } };
}

test("Only private chats with an allowed sender and a valid webhook secret reach the editor", async () => {
    const s = setup();
    assert.equal((await s.deliver(msg("Hello"), "wrong")).status, 403);
    for (const extra of [{ from: { id: 102 } }, { chat: { ...chat, type: "group" } },
        { chat: { ...chat, id: 102 }, from: { id: 102 } }]) await s.deliver(msg("Hello", extra));
    assert.equal(s.sent.length, 0);
    assert.equal(s.commits.size, 0);
});

test("Invalid input clears previous draft; cancellation and expiry invalidate buttons", async () => {
    const s = setup();
    for (const extra of [{ text: "Позвоните +7 (999) 123-45-67" }, { text: "post@example.test" },
        { text: "x".repeat(141) }, { text: undefined, document: {}, caption: "Document" },
        { media_group_id: "group" }, { forward_origin: {} },
        { photo: [{ file_id: "id", file_size: photoLimit + 1 }] }]) {
        await s.deliver(msg("Старый черновик"));
        const section = s.button();
        await s.deliver(msg("Объявление", extra));
        await s.deliver(click(section));
        assert.match(s.sent.at(-1).text, /закрыт/);
    }
    for (const expire of [false, true]) {
        await s.deliver(msg("Черновик"));
        await s.deliver(click(s.button()));
        const confirm = s.button(), cancel = s.button(1);
        if (expire) s.expireDraft(); else await s.deliver(click(cancel));
        await s.deliver(click(confirm));
        assert.match(s.sent.at(-1).text, /закрыт/);
    }
    assert.equal(s.commits.size, 0);
});

for (const [section, col] of [["news", 0], ["announcements", 1]]) {
    test(section + ": webhook, preview, explicit confirmation, GitHub commit and redelivery", async () => {
        const s = setup();
        const text = "Проверка " + section + "\nТекст <пример> для локальной проверки.";
        const input = section === "news" ? msg(text) : msg(undefined, {
            caption: text, photo: [{ file_id: "sample", file_size: 1000 }] });
        await s.deliver(msg("/start"));
        await s.deliver(input);
        const choice = s.button(0, col), id = choice.split(":")[1];
        await s.deliver(click("confirm:" + id));
        assert.equal(s.commits.size, 0);
        await s.deliver(click(choice));
        assert.ok(s.sent.at(-1).text.includes(text));
        assert.equal(s.sent.some(call => call.method === "sendPhoto"), section === "announcements");
        const confirm = s.button();
        assert.equal(s.commits.size, 0);
        s.failReceipt();
        assert.equal((await s.deliver(click(confirm), "test-secret", 20)).status, 503);
        assert.equal((await s.deliver(click(confirm), "test-secret", 20)).status, 200);
        await s.deliver(click(confirm), "test-secret", 20);
        await s.deliver(click(confirm), "test-secret", 21);
        assert.equal(s.commits.size, 1);
        const [[path, content]] = s.commits.entries();
        assert.ok(path.endsWith("/" + id + ".json"));
        const json = Buffer.from(content, "base64").toString("utf8");
        const post = JSON.parse(json);
        assert.equal(post.section, section);
        assert.equal(post.text, text);
        assert.equal(post.photo, section === "announcements" ? JPEG : null);
        assert.deepEqual(Object.keys(post).sort(), ["date", "photo", "section", "text"]);
        if (process.env.SNT_TEST_POST_DIR)
            await writeFile(join(process.env.SNT_TEST_POST_DIR, id + ".json"), json, { flag: "wx" });
    });
}

const JPEG = "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCOAAmv/9k=";
test("Production posts use the dedicated main branch while fee configuration remains staging", async () => {
    const s = setup("main");
    await s.deliver(msg("Новогоднее поздравление"));
    await s.deliver(click(s.button()));
    await s.deliver(click(s.button()));
    assert.equal(s.commits.size, 1);
    assert.match(s.sent.at(-1).text, /после автоматической сборки/);
});
