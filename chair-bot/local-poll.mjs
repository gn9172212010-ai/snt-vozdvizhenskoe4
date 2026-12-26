import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, unlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import worker, { handle } from "./worker.js";
import { menu } from "./menu.js";
import { services } from "./services.js";

// The local exercise accepts only these fictional captions and a bot-issued sample.
export const sampleText = "ТЕСТ. Новость\nВымышленный материал для проверки редактора.";
export const sampleCaption = "ТЕСТ. Фото\nВымышленное объявление для проверки фотографии.";
const picture = Buffer.from("/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCOAAmv/9k=", "base64");

function saveOnce(file, json) {
    if (existsSync(file)) {
        if (readFileSync(file, "utf8") !== json) throw Error("Содержимое тестовой записи различается.");
        return;
    }
    // The polling process holds the directory's single-writer lock.
    const temporary = file + "." + randomUUID() + ".tmp";
    writeFileSync(temporary, json, { flag: "wx", mode: 0o600, flush: true });
    try { renameSync(temporary, file); }
    finally { if (existsSync(temporary)) unlinkSync(temporary); }
}

export async function openLocalPoll(env, http = fetch) {
    if (!env.BOT_TOKEN || !env.BOT_USERNAME || !/^\d+(?:\s*,\s*\d+)*$/.test(env.EDITOR_IDS || ""))
        throw Error("Задайте BOT_TOKEN, BOT_USERNAME и EDITOR_IDS.");
    const root = realpathSync(resolve(env.SNT_TEST_DIR || "."));
    if (dirname(root) !== realpathSync(tmpdir()) || !/^snt-chair-test-[a-zA-Z0-9-]+$/.test(basename(root)))
        throw Error("Нужна отдельная папка snt-chair-test-* внутри временной папки.");

    const lock = new DatabaseSync(join(root, "owner.sqlite"));
    let db;
    try {
        // OS releases the exclusive SQLite lock even after a process crash.
        lock.exec("BEGIN EXCLUSIVE");
        db = new DatabaseSync(join(root, "session.sqlite"));
        db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        const get = key => JSON.parse(db.prepare("SELECT value FROM kv WHERE key=?").get(key)?.value || "null");
        const put = (key, value) => db.prepare("INSERT OR REPLACE INTO kv VALUES (?,?)").run(key, JSON.stringify(value));
        async function telegram(method, body = {}) {
            const form = body instanceof FormData;
            const result = await http("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
                method: "POST", redirect: "error", signal: AbortSignal.timeout(45000),
                headers: form ? {} : { "Content-Type": "application/json" }, body: form ? body : JSON.stringify(body)
            });
            if (!result.ok) throw Error("Ошибка Telegram.");
            const data = await result.json();
            if (!data.ok) throw Error("Telegram отклонил запрос.");
            return data.result;
        }
        const bot = await telegram("getMe");
        if (!bot.is_bot || bot.username?.toLowerCase() !== env.BOT_USERNAME.replace(/^@/, "").toLowerCase() ||
            (await telegram("getWebhookInfo")).url || (get("bot") && get("bot") !== bot.id))
            throw Error("Проверьте имя тестового бота, его webhook и папку испытания.");
        put("bot", bot.id);
        const api = services({ BOT_TOKEN: env.BOT_TOKEN, EDITOR_IDS: env.EDITOR_IDS }, http);
        const posts = join(root, "posts");
        mkdirSync(posts, { recursive: true, mode: 0o700 });
        async function authorized(update) {
            const msg = update.message;
            const chat = (msg || update.callback_query.message).chat.id;
            if (msg?.text === "/sample") {
                const form = new FormData();
                form.set("chat_id", String(chat));
                form.set("caption", sampleCaption);
                form.set("photo", new Blob([picture], {type:"image/jpeg"}), "sample.jpg");
                const sent = await telegram("sendPhoto", form);
                put("samples:" + chat, sent.photo.map(photo => photo.file_unique_id));
                return;
            }
            if (msg?.photo && (!msg.caption || msg.caption === sampleCaption)) {
                const ids = get("samples:" + chat) || [];
                // Only the actual renditions previously issued by this test bot qualify.
                const photos = msg.photo.filter(photo => ids.includes(photo.file_unique_id));
                if (photos.length) {
                    update = { ...update, message: { ...msg, photo: photos, forward_origin: undefined } };
                } else {
                    await api.send(chat, "Получите образец командой /sample и перешлите его сюда.");
                    return;
                }
            } else if (msg && ![sampleText, "/start", "/cancel", ...Object.values(menu)].includes(msg.text)) {
                await api.send(chat, "Для текстового теста скопируйте сообщение целиком:\n\n" + sampleText +
                    "\n\nДля теста фото отправьте /sample и перешлите сюда полученное фото с подписью.");
                return;
            }
            const key = name => "draft:" + chat + (name === "state" ? "" : ":" + name);
            await handle(update, {
                get: name => get(key(name)), put: (name, value) => put(key(name), value), setAlarm: () => {}
            }, {
                ...api,
                send: (id, text, buttons) => api.send(id,
                    text.startsWith("Материал записан") ? "Тестовая запись сохранена на компьютере." : text, buttons),
                async publish(draft) {
                    const post = { section: draft.section, text: draft.text, date: new Date(draft.created).toISOString(),
                        photo: draft.photo ? await api.readPhoto(draft.photo) : null };
                    saveOnce(join(posts, draft.id + ".json"), JSON.stringify(post));
                }
            });
        }
        // This test adapter exercises private editing only. It deliberately has no group import configuration.
        const localEnv = { EDITOR_IDS: env.EDITOR_IDS, WEBHOOK_SECRET: randomUUID(), EDITORS: {
            idFromName: id => id,
            get: () => ({ async fetch(_, opts) { await authorized(JSON.parse(opts.body)); return new Response("ok"); } })
        } };
        return {
            async poll() {
                db.prepare("DELETE FROM kv WHERE key LIKE 'draft:%' AND json_extract(value,'$.expires') <= ?").run(Date.now());
                const cursor = get("cursor");
                const updates = await telegram("getUpdates", { timeout: 25, limit: 20,
                    ...(cursor && Date.now() - cursor.time < 6 * 86400000 ? { offset:cursor.next } : {}),
                    allowed_updates: ["message", "callback_query"] });
                for (const update of updates) {
                    const response = await worker.fetch(new Request("https://local.invalid/telegram", {
                        method:"POST", headers:{"X-Telegram-Bot-Api-Secret-Token":localEnv.WEBHOOK_SECRET},
                        body: JSON.stringify(update)
                    }), localEnv);
                    if (!response.ok) throw Error("Не удалось обработать обновление.");
                    put("cursor", { next: update.update_id + 1, time: Date.now() });
                }
            },
            close() { db.close(); lock.close(); }
        };
    } catch (error) { db?.close(); lock.close(); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const local = await openLocalPoll(process.env);
        console.log("Локальный тест активен. Для остановки нажмите Ctrl+C.");
        let stopping = false;
        process.once("SIGINT", () => { stopping = true; });
        try {
            while (!stopping) {
                try { await local.poll(); }
                catch { console.error("Ошибка опроса или записи. Повтор через пять секунд."); await delay(5000); }
            }
        } finally { local.close(); }
    } catch { console.error("Не удалось открыть тестовый контур. Проверьте настройки, имя бота, webhook и отсутствие второго процесса."); process.exitCode = 1; }
}
