import { Buffer } from "node:buffer";
import { votingServices } from "./voting-flow.js";
import { feeServices } from "./fee-services.js";

export const photoLimit = 400 * 1024;

export function approvedIds(value) {
    if (typeof value !== "string" || !/^\s*[1-9]\d*(?:\s*,\s*[1-9]\d*)*\s*$/.test(value)) return [];
    return value.split(",").map(id => id.trim());
}

export function services(env, http = fetch) {
    const postBranch = env.POST_BRANCH || env.BRANCH;
    async function telegram(method, body) {
        const response = await http("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
        });
        if (!response.ok) throw Error("Telegram temporarily unavailable");
        const data = await response.json();
        if (!data.ok) throw Error("Telegram rejected request");
        return data.result;
    }

    async function readPhoto(id) {
        const file = await telegram("getFile", { file_id: id });
        if (!file.file_path || !file.file_size || file.file_size > photoLimit) throw Error("Invalid image size");
        const response = await http("https://api.telegram.org/file/bot" + env.BOT_TOKEN + "/" + file.file_path);
        if (!response.ok) throw Error("Image unavailable");
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length !== file.file_size || !bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])))
            throw Error("Invalid JPEG");
        return bytes.toString("base64");
    }

    async function publish(draft) {
        const url = "https://api.github.com/repos/" + env.REPOSITORY + "/contents/src/data/posts/" + draft.id + ".json";
        const headers = { Authorization: "Bearer " + env.GITHUB_TOKEN, "User-Agent": "snt-chair-editor",
            "Content-Type": "application/json" };
        const post = { section: draft.section, text: draft.text, date: new Date(draft.created).toISOString(),
            photo: draft.photo ? await readPhoto(draft.photo) : null };
        const content = Buffer.from(JSON.stringify(post)).toString("base64");
        const response = await http(url, { method: "PUT", headers,
            body: JSON.stringify({ branch: postBranch, message: "Материал правления СНТ", content }) });
        if (response.status === 201) return;
        // A retry after a lost response must match the original file byte for byte.
        if ([409, 422].includes(response.status)) {
            const existing = await http(url + "?ref=" + encodeURIComponent(postBranch), { headers });
            if (existing.ok && (await existing.json()).content?.replace(/\s/g, "") === content) return;
        }
        throw Error("Publication not confirmed");
    }

    return {
        ...feeServices(env, http),
        ...votingServices(env, http),
        canManageVoting: id => approvedIds(env.VOTING_EDITOR_IDS).includes(String(id)),
        canPublishPosts: id => approvedIds(env.EDITOR_IDS).includes(String(id)),
        canManageFees: id => approvedIds(env.FEE_EDITOR_IDS).includes(String(id)),
        postBranch, publish, readPhoto,
        send: (chat_id, text, buttons) => telegram("sendMessage", { chat_id, text,
            ...(buttons ? { reply_markup: Array.isArray(buttons) ? { inline_keyboard: buttons } : buttons } : {}) }),
        async sendCodes(chat_id, codes) {
            if (!approvedIds(env.VOTING_EDITOR_IDS).includes(String(chat_id))) throw Error("Access denied");
            const rows=codes.map(c=>{
                if(!/^[0-9]{1,5}[А-ЯA-Z]?$/u.test(c.plotNumber)||! /^[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$/.test(c.code)) throw Error("Invalid code data");
                return c.plotNumber+";"+c.code;
            });
            const form=new FormData();
            form.append("chat_id",String(chat_id));
            form.append("document",new Blob(["\uFEFFУчасток;Код\r\n"+rows.join("\r\n")],{type:"text/csv;charset=utf-8"}),"individual-codes.csv");
            const res=await http("https://api.telegram.org/bot"+env.BOT_TOKEN+"/sendDocument",{method:"POST",body:form});
            if(!res.ok||!(await res.json()).ok)throw Error("Codes delivery not confirmed");
        },
        previewPhoto: (chat_id, photo) => telegram("sendPhoto", { chat_id, photo }),
        async ack(id) {
            // Telegram can expire button acknowledgements before redelivering a webhook.
            try { await telegram("answerCallbackQuery", { callback_query_id: id }); } catch {}
        }
    };
}
