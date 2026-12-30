import assert from "node:assert/strict";
import test from "node:test";
import { menu } from "./menu.js";
import worker, { Editor } from "./worker.js";

const chat = { type: "private", id: 101 };
const group = { type: "supergroup", id: -100123456 };
const photo = [{ file_id: "fixture", file_size: 100 }];
const user = { id: 101, is_bot: false };

function setup(overrides = {}) {
    const sent = [], publications = [];
    const env = { WEBHOOK_SECRET: "fixture", EDITOR_IDS: "101", FEE_EDITOR_IDS: "102",
        ANNOUNCEMENTS_CHAT_ID: String(group.id), ANNOUNCEMENTS_TOPIC_ID: "42", ...overrides };
    const editors = new Map();
    env.EDITORS = { idFromName: id => id, get(id) {
        if (!editors.has(id)) {
            const state = new Map();
            const editor = new Editor({ storage: {
                get: key => structuredClone(state.get(key)), put: (key, value) => state.set(key, structuredClone(value)),
                setAlarm() {}, delete: key => state.delete(key)
            } }, env);
            Object.assign(editor.api, {
                send: (id, text, markup) => sent.push({ id, text, markup }),
                previewPhoto: (id, photo) => sent.push({ id, photo }), ack() {},
                publish: draft => publications.push(structuredClone(draft))
            });
            editors.set(id, editor);
        }
        return { fetch: (url, options) => editors.get(id).fetch(new Request(url, options)) };
    } };
    let updateId = 0;
    async function deliver(update) {
        const response = await worker.fetch(new Request("https://worker.invalid/telegram", {
            method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "fixture" },
            body: JSON.stringify({ update_id: ++updateId, ...update })
        }), env);
        assert.equal(response.status, 200);
    }
    return { sent, publications, deliver, editors,
        text: (text, extra) => deliver({ message: { chat, from: user, text, ...extra } }),
        click: data => deliver({ callback_query: { id: "fixture", message: { chat }, from: user, data } }),
        confirm: () => sent.at(-1).markup[0][0].callback_data,
        keys: () => sent.at(-1).markup.keyboard.flat().map(button => button.text) };
}

test("Start shows role-specific buttons; cancel and old confirmations cannot publish", async () => {
    const s = setup();
    await s.text("/start", { chat: { ...chat, id: 199 }, from: { ...user, id: 199 } });
    assert.equal(s.sent.length, 0);
    await s.text("/start", { chat: { ...chat, id: 102 }, from: { ...user, id: 102 } });
    assert.ok(s.keys().includes(menu.fees));
    assert.ok(!s.keys().includes(menu.news));
    const feeUser = { chat: { ...chat, id: 102 }, from: { ...user, id: 102 } };
    await s.text(menu.fees, feeUser);
    await s.text("/start", feeUser);
    assert.ok(s.keys().includes(menu.fees));
    await s.text("/start");
    assert.ok(s.sent.at(-1).markup.is_persistent);
    for (const key of [menu.news, menu.announcements, menu.photo, menu.home, menu.help])
        assert.ok(s.keys().includes(key));
    assert.ok(!s.keys().includes(menu.fees));
    await s.text(menu.news);
    assert.ok(s.keys().includes(menu.photo));
    await s.text("Заголовок\nТекст");
    const stale = s.confirm();
    await s.text(menu.photo);
    await s.click(stale);
    assert.equal(s.publications.length, 0);
    await s.text(undefined, { photo });
    assert.equal(s.sent.at(-2).photo, "fixture");
    const cancelled = s.confirm();
    await s.text(menu.cancel);
    await s.click(cancelled);
    assert.equal(s.publications.length, 0);
    await s.text(menu.announcements);
    await s.text(undefined, { photo, caption: "Общее объявление" });
    const confirmed = s.confirm();
    await s.click(confirmed);
    await s.click(confirmed);
    assert.equal(s.publications.length, 1);
    assert.equal(s.publications[0].section, "announcements");
    assert.equal(s.publications[0].photo, "fixture");
});

const post = { chat: group, from: user, is_topic_message: true, message_thread_id: 42,
    message_id: 200, date: 1800000000, text: "Вывоз веток\nКонтейнер открыт до пятницы." };

test("Group import requires both IDs, approved author and a safe original post", async () => {
    for (const vars of [{ ANNOUNCEMENTS_CHAT_ID: undefined }, { ANNOUNCEMENTS_TOPIC_ID: undefined },
        { ANNOUNCEMENTS_TOPIC_ID: "42,43" }, { EDITOR_IDS: "101,invalid" }]) {
        const s = setup(vars);
        await s.deliver({ message: post });
        assert.equal(s.editors.size, 0);
    }
    const s = setup();
    for (const change of [{ chat: { ...group, id: -100123457 } }, { message_thread_id: 43 }, { is_topic_message: false },
        { from: { ...user, id: 102 } }, { from: { ...user, is_bot: true } }, { sender_chat: group }])
        await s.deliver({ message: { ...post, ...change } });
    await s.deliver({ edited_message: post });
    assert.equal(s.editors.size, 0);
    for (const change of [{ forward_origin: {} }, { media_group_id: "album" },
        { reply_to_message: { message_id: 21, message_thread_id: 42 } },
        { text: "Телефон +7 (999) 123-45-67" }, { text: "Личный адрес name@example.invalid" },
        { entities: [{ type: "text_mention" }] }, { text: undefined, document: {} }])
        await s.deliver({ message: { ...post, ...change } });
    assert.equal(s.publications.length, 0);
    await s.deliver({ message: post });
    await s.deliver({ message: { ...post, text: "Повтор" } });
    await s.deliver({ message: { ...post, message_id: 201, text: undefined, photo, caption: "Фото контейнера",
        reply_to_message: { message_id: 42, forum_topic_created: {} } } });
    assert.equal(s.sent.length, 0);
    for (const draft of s.publications) assert.match(draft.id, /^telegram-[0-9a-f]{64}$/);
    assert.notEqual(s.publications[0].id, s.publications[1].id);
    assert.deepEqual(s.publications.map(({ section, text, photo, created }) => ({ section, text, photo, created })), [
        { section: "announcements", text: post.text, photo: null, created: post.date * 1000 },
        { section: "announcements", text: "Фото контейнера", photo: "fixture", created: post.date * 1000 }
    ]);
});

test("Photo first: menu and direct upload accept no caption; select section and add text before publish", async () => {
    for (const fromMenu of [false, true]) {
        const s = setup();
        await s.text("/start");
        if (fromMenu) await s.text(menu.photo);
        await s.text(undefined, { photo });
        const section = s.confirm(), id = section.split(":")[1];
        await s.click(section);
        assert.match(s.sent.at(-1).text, /Фото сохранено/);
        await s.click("confirm:" + id);
        assert.equal(s.publications.length, 0);
        await s.text("Заголовок\nТекст к фото");
        assert.equal(s.sent.at(-2).photo, "fixture");
        await s.click(s.confirm());
        assert.equal(s.publications.length, 1);
        assert.equal(s.publications[0].text, "Заголовок\nТекст к фото");
        assert.equal(s.publications[0].photo, "fixture");
    }
});

test("Section first then captionless photo preserves section", async () => {
    const s = setup();
    await s.text(menu.announcements);
    await s.text(undefined, { photo });
    assert.match(s.sent.at(-1).text, /Фото сохранено/);
    await s.text("Объявление");
    await s.click(s.confirm());
    assert.equal(s.publications[0].section, "announcements");
});

test("Direct photo attaches to existing text; old confirmation cannot publish", async () => {
    const s = setup();
    await s.text(menu.news);
    await s.text("Существующий заголовок");
    const old = s.confirm();
    await s.text(undefined, { photo });
    const current = s.confirm();
    await s.click(old);
    assert.equal(s.publications.length, 0);
    await s.click(current);
    assert.equal(s.publications[0].text, "Существующий заголовок");
    assert.equal(s.publications[0].photo, "fixture");
});
