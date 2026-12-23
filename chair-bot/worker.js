import { services, photoLimit } from "./services.js";

const sections = { news: "Новости", announcements: "Объявления" };
const day = 24 * 60 * 60 * 1000;
const privateData = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\d[ ()-]*){10,}|(?:паспорт|пароль|код ворот|снилс)\s*[:№\d]/iu;
const button = (text, callback_data) => ({ text, callback_data });

export default {
    async fetch(request, env) {
        if (new URL(request.url).pathname !== "/telegram" || request.method !== "POST")
            return new Response(null, { status: 404 });
        if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
            return new Response(null, { status: 403 });
        let update;
        try { update = await request.json(); } catch { return new Response(null, { status: 400 }); }
        const event = update?.callback_query || update?.message;
        const chat = update?.callback_query ? event.message?.chat : event?.chat;
        const editors = (env.EDITOR_IDS || "").split(",").map(id => id.trim());
        if (!Number.isSafeInteger(update?.update_id) || chat?.type !== "private" ||
            !Number.isSafeInteger(chat.id) || chat.id !== event.from?.id || !editors.includes(String(chat.id))) {
            return new Response("ok");
        }
        const editor = env.EDITORS.get(env.EDITORS.idFromName(String(chat.id)));
        return editor.fetch("https://internal/event", { method: "POST", body: JSON.stringify(update) });
    }
};

export class Editor {
    constructor(ctx, env) {
        this.store = ctx.storage;
        this.api = services(env);
        this.queue = Promise.resolve();
    }
    run(operation) {
        const task = this.queue.then(operation);
        this.queue = task.catch(() => {});
        return task;
    }
    async fetch(request) {
        const update = await request.json();
        try {
            await this.run(() => handle(update, this.store, this.api));
            return new Response("ok");
        } catch {
            return new Response("Retry later", { status: 503 });
        }
    }
    async alarm() {
        await this.run(async () => {
            const state = await this.store.get("state");
            if (state && state.expires <= Date.now()) await this.store.deleteAll();
        });
    }
}

function readMaterial(message) {
    if (typeof message.text !== "string" && !Array.isArray(message.photo)) return null;
    const text = (message.text || message.caption || "").trim();
    const photo = message.photo?.filter(p => p.file_id && p.file_size > 0 && p.file_size <= photoLimit).at(-1);
    if (!text || text.length > 3000 || text.split("\n")[0].length > 140 || privateData.test(text) ||
        message.forward_origin || message.media_group_id || (message.photo && !photo)) return null;
    return { id: crypto.randomUUID(), created: Date.now(), text, photo: photo?.file_id || null };
}

export async function handle(update, store, api) {
    const callback = update.callback_query;
    const message = callback?.message || update.message;
    const chat = message.chat.id;
    const state = await store.get("state");
    if (state?.expires > Date.now() && update.update_id <= state.lastUpdate) return;
    let draft = state?.draft;
    if (draft && Date.now() - draft.created >= day) draft = null;
    const say = (text, buttons) => api.send(chat, text, buttons);
    if (callback) {
        await api.ack(callback.id);
        const [action, id] = (callback.data || "").split(":");
        if (!draft || draft.id !== id) {
            await say("Этот черновик уже закрыт. Пришлите новый материал.");
        } else if (action === "cancel") {
            draft = null;
            await say("Черновик отменён.");
        } else if (Object.hasOwn(sections, action) && !draft.section) {
            if (draft.photo) await api.previewPhoto(chat, draft.photo);
            await say(sections[action] + "\n\n" + draft.text +
                "\n\nТекст и фото будут общедоступны. Убедитесь, что убраны личные сведения и коды, а люди на фото согласны на публикацию.",
                [[button("Проверено · опубликовать", "confirm:" + id)], [button("Отмена", "cancel:" + id)]]);
            draft.section = action;
        } else if (action === "confirm" && draft.section) {
            try {
                await api.publish(draft);
            } catch {
                await say("Запись в репозитории пока не подтверждена. Повторите нажатие кнопки публикации. Если ошибка повторяется, обратитесь к администратору.");
                return; // The same confirmation can be retried with its stable publication ID.
            }
            draft = null;
            await say("Материал записан в ветку публикаций. В рабочем режиме он появится на сайте после сборки.");
        }
    } else if (message.text === "/start" || message.text === "/cancel") {
        draft = null;
        await say(message.text === "/cancel" ? "Черновик отменён." :
            "Пришлите текст или одну фотографию с подписью. Первая строка станет заголовком. Для отмены отправьте /cancel.");
    } else {
        draft = readMaterial(message);
        if (draft) {
            await say("Выберите раздел", [Object.entries(sections).map(([key, label]) => button(label, key + ":" + draft.id))]);
        } else {
            await say("Черновик сброшен. Пришлите текст до 3000 знаков, заголовок до 140. Можно добавить одно фото с подписью. Уберите личные данные и коды. Альбомы, документы и пересылки не принимаются.");
        }
    }
    const expires = Date.now() + day;
    await store.setAlarm(expires);
    await store.put("state", { draft, expires, lastUpdate: update.update_id });
}