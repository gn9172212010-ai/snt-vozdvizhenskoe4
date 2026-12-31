import { menu, keyboard } from "./menu.js";
import { approvedIds, services, photoLimit } from "./services.js";
import { routeVoting } from "./voting-flow.js";
import { routeFees } from "./fee-flow.js";

const sections = { news: "Новости", announcements: "Объявления" };
const day = 24 * 60 * 60 * 1000;
const privateData = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\d[ ()-]*){10,}|(?:паспорт|пароль|код ворот|снилс)\s*[:№\d]/iu;
const button = (text, callback_data) => ({ text, callback_data });

function isAnnouncement(message, env) {
    return message?.chat?.type === "supergroup" && message.is_topic_message === true &&
        typeof env.ANNOUNCEMENTS_CHAT_ID === "string" && /^-100\d+$/.test(env.ANNOUNCEMENTS_CHAT_ID) &&
        typeof env.ANNOUNCEMENTS_TOPIC_ID === "string" && /^[1-9]\d*$/.test(env.ANNOUNCEMENTS_TOPIC_ID) &&
        Number.isSafeInteger(message.chat.id) && String(message.chat.id) === env.ANNOUNCEMENTS_CHAT_ID &&
        Number.isSafeInteger(message.message_thread_id) && String(message.message_thread_id) === env.ANNOUNCEMENTS_TOPIC_ID &&
        Number.isSafeInteger(message.message_id) && message.message_id > 0 &&
        Number.isSafeInteger(message.date) && message.date > 0 && message.date < 8.64e12 &&
        !message.sender_chat && message.from?.is_bot === false && Number.isSafeInteger(message.from.id) &&
        approvedIds(env.EDITOR_IDS).includes(String(message.from.id));
}

export default {
    async fetch(request, env) {
        if (new URL(request.url).pathname !== "/telegram" || request.method !== "POST")
            return new Response(null, { status: 404 });
        if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
            return new Response(null, { status: 403 });
        let update;
        try { update = await request.json(); } catch { return new Response(null, { status: 400 }); }
        if (!Number.isSafeInteger(update?.update_id)) return new Response("ok");
        if (!update.callback_query && isAnnouncement(update.message, env)) {
            const topic = "announcements:" + update.message.chat.id + ":" + update.message.message_thread_id;
            const editor = env.EDITORS.get(env.EDITORS.idFromName(topic));
            return editor.fetch("https://internal/event", { method: "POST", body: JSON.stringify(update) });
        }
        const event = update?.callback_query || update?.message;
        const chat = update?.callback_query ? event.message?.chat : event?.chat;
        const editors = [...approvedIds(env.EDITOR_IDS), ...approvedIds(env.FEE_EDITOR_IDS), ...approvedIds(env.VOTING_EDITOR_IDS)];
        if (chat?.type !== "private" || !Number.isSafeInteger(chat.id) || chat.id !== event.from?.id ||
            !editors.includes(String(chat.id))) {
            return new Response("ok");
        }
        const editor = env.EDITORS.get(env.EDITORS.idFromName(String(chat.id)));
        return editor.fetch("https://internal/event", { method: "POST", body: JSON.stringify(update) });
    }
};

export class Editor {
    constructor(ctx, env) {
        this.store = ctx.storage;
        this.env = env;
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
            await this.run(() => !update.callback_query && isAnnouncement(update.message, this.env)
                ? importAnnouncement(update.message, this.store, this.api)
                : handle(update, this.store, this.api));
            return new Response("ok");
        } catch {
            return new Response("Retry later", { status: 503 });
        }
    }
    async alarm() {
        await this.run(async () => {
            const now = Date.now();
            let next = Infinity;
            for (const key of ["state", "fees", "voting"]) {
                const state = await this.store.get(key);
                if (!state) continue;
                if (state.expires <= now) await this.store.delete(key);
                else next = Math.min(next, state.expires);
            }
            if (Number.isFinite(next)) await this.store.setAlarm(next);
        });
    }
}

function readMaterial(message, allowPhotoOnly = false) {
    if (typeof message.text !== "string" && !Array.isArray(message.photo)) return null;
    const text = (message.text || message.caption || "").trim();
    const photo = Array.isArray(message.photo) && message.photo.filter(p =>
        typeof p?.file_id === "string" && p.file_id && p.file_size > 0 && p.file_size <= photoLimit)
        .reduce((largest, p) => p.file_size > (largest?.file_size ?? 0) ? p : largest, null);
    if ((!text && !(allowPhotoOnly && photo)) || text.length > 3000 || text.split("\n")[0].length > 140 || privateData.test(text) ||
        message.forward_origin || message.media_group_id || message.has_protected_content || (message.photo && !photo)) return null;
    return { id: crypto.randomUUID(), created: Date.now(), text, photo: photo?.file_id || null };
}

async function importAnnouncement(message, store, api) {
    if (message.text?.startsWith("/") || message.caption?.startsWith("/") || message.via_bot ||
        message.reply_to_message && !(message.reply_to_message.forum_topic_created &&
            message.reply_to_message.message_id === message.message_thread_id) ||
        message.external_reply || message.quote || message.reply_to_story ||
        [...(message.entities || []), ...(message.caption_entities || [])].some(entity =>
            ["phone_number", "email", "mention", "text_mention", "text_link"].includes(entity.type))) return;
    const draft = readMaterial(message);
    if (!draft) return;
    const original = `${message.chat.id}:${message.message_thread_id}:${message.message_id}`;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(original));
    const id = "telegram-" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    if (await store.get(id)) return;
    await api.publish({ ...draft, id, section: "announcements", created: message.date * 1000 });
    await store.put(id, true);
}

export async function handle(update, store, api) {
    const callback = update.callback_query;
    const message = callback?.message || update.message;
    const chat = message.chat.id;
    if (await routeVoting(update, store, api)) return;
    if (await routeFees(update, store, api)) return;
    const state = await store.get("state");
    if (state?.expires > Date.now() && update.update_id <= state.lastUpdate) return;
    const active = state?.expires > Date.now();
    let pending = active ? state.pending : null;
    const canPost = api.canPublishPosts?.(chat) === true;
    const canFees = api.canManageFees?.(chat) === true;
    const home = keyboard(canPost, canFees, false, api.canManageVoting?.(chat) === true);
    const editing = keyboard(canPost, canFees, true);
    let draft = active ? state.draft : null;
    if (draft && Date.now() - draft.created >= day) draft = null;
    const say = (text, buttons) => api.send(chat, text, buttons);
    const text = callback ? null : message.text;
    async function chooseSection() {
        await say("Выберите раздел", [Object.entries(sections).map(([key, label]) => button(label, key + ":" + draft.id))]);
    }
    async function nextStep() {
        if (!draft.section) return chooseSection();
        if (!draft.text) {
            await say("Фото сохранено. Пришлите заголовок и, при необходимости, текст отдельным сообщением.", editing);
            return;
        }
        await preview();
    }
    async function preview() {
        if (draft.photo) await api.previewPhoto(chat, draft.photo);
        await say(sections[draft.section] + "\n\n" + draft.text +
            "\n\nПроверьте текст, фото, личные данные и согласие на публикацию.", [
                [button("Проверено · опубликовать", "confirm:" + draft.id)],
                [button("Отмена", "cancel:" + draft.id)]
            ]);
    }
    if (["/start", "/cancel", menu.home, menu.back, menu.cancel].includes(text)) {
        draft = null;
        pending = null;
        await say(text === "/start" ? "Выберите действие в главном меню." : "Черновик закрыт. Выберите действие.", home);
    } else if (text === menu.help || text === menu.status) {
        const status = draft ? "Есть черновик. Публикация требует подтверждения." :
            pending ? "Ожидается материал для черновика." : "Открытых черновиков публикаций нет.";
        await say(text === menu.status ? status : "Выберите раздел в главном меню и следуйте подсказкам. «Отмена» закрывает черновик. " + status,
            pending || draft ? editing : home);
    } else if (!canPost) {
        // Financial authorization does not grant access to ordinary publication.
        if (callback) await api.ack(callback.id);
        await say("Выберите доступный раздел.", home);
    } else if (text === menu.news || text === menu.announcements) {
        pending = text === menu.news ? "news" : "announcements";
        if (draft?.photo && !draft.text) {
            draft.section = pending;
            pending = null;
            await nextStep();
        } else {
            draft = null;
            await say("Раздел «" + sections[pending] + "». Пришлите текст или фото. Первую строку текста используем как заголовок.", editing);
        }
    } else if (text === menu.photo) {
        if (draft) {
            draft.id = crypto.randomUUID();
            pending = "photo";
            await say("Пришлите одно фото для текущего черновика. После этого проверьте новый предпросмотр.", editing);
        } else {
            await say("Пришлите одну фотографию. Подпись необязательна: раздел и текст можно добавить потом.", editing);
        }
    } else if (text === menu.fees) {
        await say("Выберите доступный раздел.", home);
    } else if (callback) {
        await api.ack(callback.id);
        const [action, id] = (callback.data || "").split(":");
        if (!draft || draft.id !== id) {
            await say("Этот черновик уже закрыт. Пришлите новый материал.");
        } else if (action === "cancel") {
            draft = null;
            pending = null;
            await say("Черновик отменён.", home);
        } else if (Object.hasOwn(sections, action) && !draft.section) {
            draft.section = action;
            await nextStep();
        } else if (action === "confirm" && draft.section && draft.text && pending !== "photo") {
            try {
                await api.publish(draft);
            } catch {
                await say("Запись в репозитории пока не подтверждена. Повторите нажатие кнопки публикации. Если ошибка повторяется, обратитесь к администратору.");
                return; // The same confirmation can be retried with its stable publication ID.
            }
            draft = null;
            await say(api.postBranch === "main"
                ? "Материал записан. Он появится на сайте после автоматической сборки."
                : "Материал записан в тестовую ветку публикаций.", home);
        }
    } else if (pending === "photo" && draft) {
        const candidate = message.photo && readMaterial({ ...message, text: draft.text }, true);
        if (candidate?.photo && !message.caption) {
            draft.photo = candidate.photo;
            pending = null;
            await nextStep();
        } else await say("Нужно одно фото без подписи. Чтобы выйти, нажмите «Отмена».", editing);
    } else {
        const material = readMaterial(message, true);
        if (draft?.photo && !draft.text && material?.text && !material.photo) {
            draft.text = material.text;
            draft.id = crypto.randomUUID();
            await nextStep();
        } else if (draft?.text && material?.photo && !material.text) {
            draft.photo = material.photo;
            draft.id = crypto.randomUUID();
            await nextStep();
        } else if (material) {
            draft = material;
            if (Object.hasOwn(sections, pending)) draft.section = pending;
            pending = null;
            await nextStep();
        } else {
            draft = null;
            await say("Черновик сброшен. Пришлите текст до 3000 знаков, заголовок до 140. Можно прислать одно фото, даже без подписи. Уберите личные данные и коды. Альбомы, документы и пересылки не принимаются.");
        }
    }
    const expires = Date.now() + day;
    await store.setAlarm(expires);
    await store.put("state", { draft, pending, expires, lastUpdate: update.update_id });
}
