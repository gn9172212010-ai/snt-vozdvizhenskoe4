import { menu, keyboard } from "./menu.js";

const button = (text, callback_data) => ({text, callback_data});
const ttl = 30 * 60 * 1000;
const privateData = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\d[ ()-]*){10,}|(?:паспорт|пароль|снилс)\s*[:№\d]/iu;

export function votingServices(env, http = fetch) {
    const base = String(env.VOTING_API_URL || "").replace(/\/$/, "");
    // Only explicitly configured Russian-hosted HTTPS API origins may receive administrative credentials.
    const configured = /^https:\/\/(?:[a-z0-9-]+\.apigw\.yandexcloud\.net|f[0-9]+\.xsph\.ru|snt-vozdvizhenskoe-voting\.host67\.com)$/i.test(base) && Boolean(env.VOTING_ADMIN_KEY);
    async function request(path, method = "GET", data) {
        if (!configured) throw Error("Voting backend not configured");
        const res = await http(base + path, {
            method, redirect: "error",
            headers: method === "POST" ? {"Content-Type":"application/json","X-Admin-Key":env.VOTING_ADMIN_KEY} : {},
            ...(data ? {body:JSON.stringify(data)} : {})
        });
        if (!res.ok) throw Error("Voting backend rejected request");
        return res.json();
    }
    return {
        votingConfigured: configured,
        activePoll: async () => (await request("/polls/active")).active,
        pollHistory: async () => (await request("/polls/history")).history,
        createPoll: async (draft) => {
            const result = await request("/admin/polls", "POST", {question:draft.question, options:draft.options, plots:draft.plots, requestId:draft.id});
            if (!result.ok) throw Error("Creation not confirmed");
            return result;
        },
        issueCodes: async id => {
            const r=await request("/admin/polls/" + encodeURIComponent(id) + "/codes", "POST");
            if (!r.ok || !Array.isArray(r.codes)) throw Error("Codes unavailable");
            return r.codes;
        },
        closePoll: async id => {
            const result = await request("/admin/polls/" + encodeURIComponent(id) + "/close", "POST");
            if (!result.ok) throw Error("Closure not confirmed");
        }
    };
}

export async function routeVoting(update, store, api) {
    const q = update.callback_query;
    const msg = q?.message || update.message;
    const chat = msg.chat.id;
    const text = (update.message?.text || "").trim();
    const action = q?.data || "";
    const open = text === menu.voting || text === "/voting";
    const request = open || action.startsWith("vote:");
    let state = await store.get("voting");
    if (state?.expires <= Date.now()) state = null;
    if (!request && !state) return false;
    if (msg.chat.type !== "private" || api.canManageVoting?.(chat) !== true) {
        if (request) {
            if (q) await api.ack(q.id);
            await api.send(chat, "У вас нет доступа к управлению голосованиями.");
        }
        return request;
    }
    // Other bot workflows must never interpret voting input as a publication.
    if (!request && [menu.news, menu.announcements, menu.photo, menu.fees, menu.home, menu.back, menu.help, "/start", "/fees"].includes(text)) {
        if (state) await store.delete?.("voting");
        return false;
    }
    if (!request && q) return false;
    if (state && update.update_id <= state.lastUpdate) return true;
    const say = (message, buttons) => api.send(chat, message, buttons);
    const home = keyboard(api.canPublishPosts?.(chat) === true, api.canManageFees?.(chat) === true, false, true);
    const save = async (stage, fields={}) => {
        state = {stage, ...fields, expires:Date.now()+ttl, lastUpdate:update.update_id};
        await store.put("voting", state);
        await store.setAlarm(state.expires);
    };
    if (q) await api.ack(q.id);
    if (text === menu.cancel || text === "/cancel") {
        await store.delete?.("voting");
        await say("Черновик голосования закрыт.", home);
        return true;
    }
    if (!api.votingConfigured) {
        await say("База голосований пока не подключена. Администратор настроит защищённый API.", home);
        return true;
    }
    try {
        if (open) {
            await store.delete?.("voting");
            await store.delete?.("fees");
            await store.delete?.("state");
            const poll = await api.activePoll();
            const id = crypto.randomUUID();
            await save("menu", {id, pollId:poll?.pollId});
            await say(poll ? "Открыто голосование:\n" + poll.question : "Открытых голосований нет.", [
                [button(poll ? "Закрыть голосование" : "Создать голосование", "vote:" + (poll ? "close" : "new") + ":" + id)],
                ...(poll ? [[button("Коды участков", "vote:codes:" + id)]] : []),
                [button("История и итоги", "vote:history:" + id)]
            ]);
        } else if (state && action === "vote:history:" + state.id) {
            const history = await api.pollHistory();
            if (!Array.isArray(history)) throw Error("Invalid history");
            const recent = history.slice(0, 10);
            if (!recent.length) await say("Завершённых голосований пока нет.");
            for (const poll of recent) await say([poll.question, "Всего голосов: " + poll.totalVotes,
                ...poll.options.map(o => o.text + " — " + o.votes)].join("\n").slice(0,3900));
            await say("Полная история доступна на сайте. Открыть меню: /voting.", home);
            await store.delete?.("voting");
        } else if (state?.stage === "menu" && action === "vote:new:" + state.id && !state.pollId) {
            await save("question", {id:state.id});
            await say("Пришлите вопрос (до 300 символов, без личных данных).");
        } else if (state?.stage === "question" && !q) {
            if (!text || text.startsWith("/") || text.length > 300 || privateData.test(text)) {
                await say("Нужен вопрос до 300 символов без личных данных. Отмена: /cancel.");
                return true;
            }
            await save("options", {id:state.id, question:text});
            await say("Пришлите варианты ответа, каждый с новой строки. Например:\nЗа\nПротив\nВоздержался");
        } else if (state?.stage === "options" && !q) {
            const options = text.split("\n").map(x=>x.trim()).filter(Boolean);
            if (options.length<2 || options.length>10 || new Set(options).size!==options.length ||
                options.some(x=>x.length>100 || privateData.test(x) || x.startsWith("/"))) {
                await say("Нужно 2–10 разных вариантов, каждый до 100 символов, без личных данных.");
                return true;
            }
            await save("plots", {id:state.id, question:state.question, options});
            await say("Укажите точные номера участков, допущенных к голосованию, через пробел, запятую или с новой строки. Не вводите ФИО и e-mail.");
        } else if (state?.stage === "plots" && !q) {
            const plots=text.split(/[\s,;]+/u).filter(Boolean).map(x=>x.toUpperCase().replace(/^0+(?=\d)/,""));
            if (!plots.length || plots.length>500 || new Set(plots).size!==plots.length || plots.some(x=>! /^[0-9]{1,5}[А-ЯA-Z]?$/u.test(x))) {
                await say("Нужны уникальные номера участков (например 1, 4, 12А).");return true;
            }
            await save("confirm", {id:state.id, question:state.question, options:state.options,plots});
            await say("Проверьте перед публикацией:\n" + state.question + "\n" + state.options.join("\n") + "\nУчастков: " + plots.length + "\n" + plots.join(", "),
                [[button("Опубликовать", "vote:confirm:" + state.id),button("Отмена", "vote:cancel:" + state.id)]]);
        } else if (state?.stage === "confirm" && action === "vote:confirm:" + state.id) {
            const result=await api.createPoll(state);
            await store.delete?.("voting");
            await say("Голосование опубликовано. Откройте «Голосования» → «Коды участков» для получения кодов. Рассылайте каждый код только владельцу соответствующего участка.", home);
        } else if (state?.stage === "menu" && state.pollId && action === "vote:codes:" + state.id) {
            const codes=await api.issueCodes(state.pollId);
            await api.sendCodes(chat,codes);
            await say("Коды относятся только к этому голосованию. Каждый код высылайте отдельно владельцу его участка; не пересылайте весь список.",home);
        } else if (state?.stage === "menu" && state.pollId && action === "vote:close:" + state.id) {
            const poll = await api.activePoll();
            if (!poll || poll.pollId !== state.pollId) throw Error("Active poll changed");
            await save("close", {id:state.id,pollId:state.pollId});
            await say("Закрыть голосование «" + poll.question + "»? Новые голоса больше не принимаются.",
                [[button("Закрыть", "vote:finish:" + state.id),button("Отмена", "vote:cancel:" + state.id)]]);
        } else if (state?.stage === "close" && action === "vote:finish:" + state.id) {
            await api.closePoll(state.pollId);
            await store.delete?.("voting");
            await say("Голосование закрыто. Итоги доступны в истории на сайте.", home);
        } else if (state && action === "vote:cancel:" + state.id) {
            await store.delete?.("voting");
            await say("Действие отменено.", home);
        } else {
            await say("Откройте /voting для нового действия. Для выхода — /cancel.", home);
        }
    } catch {
        await say("База голосований не подтвердила операцию. Проверьте статус через /voting перед повтором.", home);
    }
    return true;
}
