import { Buffer } from "node:buffer";
import { parseWorkbook, workbookLimit } from "./fee-workbook.js";

// Add future protocols here only after reviewing the public PDF and its adoption.
export const approvedProtocols = [{
    year: 2026, title: "Протокол ОСС № 1 от 2026-06-13", path: "/docs/protocols/protocol-13-06-2026.pdf",
    digest: "d7e3bc67dde84f2922e99541c8b8c9cc507020989afabba8f5cf2d306d5ca266",
    blob: "0bbc0f19412c7e038fcdfe533f0e823535b838db"
}];

export class FeeInputError extends Error {}

export function feeServices(env, http = fetch, catalog = approvedProtocols) {
    const repo = "https://api.github.com/repos/" + env.REPOSITORY + "/contents/";
    const headers = { Authorization: "Bearer " + env.GITHUB_TOKEN, "User-Agent": "snt-chair-editor",
        "Content-Type": "application/json" };
    const ref = "?ref=" + encodeURIComponent(env.BRANCH);
    const ledger = repo + "src/data/fee-ledger.json";
    async function download(doc, limit) {
        if (!Number.isSafeInteger(doc.file_size) || doc.file_size < 1 || doc.file_size > limit)
            throw new FeeInputError("Недопустимый размер вложения.");
        const info = await http("https://api.telegram.org/bot" + env.BOT_TOKEN + "/getFile", {
            method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({file_id:doc.file_id}) });
        if (!info.ok) throw Error("Telegram getFile failed");
        const file = (await info.json()).result;
        if (file?.file_size !== doc.file_size || !file.file_path) throw new FeeInputError("Вложение недоступно.");
        const res = await http("https://api.telegram.org/file/bot" + env.BOT_TOKEN + "/" + file.file_path);
        if (!res.ok) throw Error("Download failed");
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length !== doc.file_size) throw new FeeInputError("Размер файла изменился.");
        return bytes;
    }
    function sourceFor(version) {
        const source = catalog.find(p => p.year === Number(version.year) && p.title === version.protocol);
        if (!source) throw new FeeInputError("Протокол для этого года ещё не одобрен администратором.");
        return source;
    }
    async function verifyRepo(source) {
        const res = await http(repo + "public" + source.path + ref, {headers});
        if (!res.ok || (await res.json()).sha !== source.blob)
            throw new FeeInputError("Утверждённый PDF отсутствует в ветке или изменился.");
    }
    return {
        async feeWorkbook(doc) {
            if (!/\.xlsx$/i.test(doc.file_name || "")) throw new FeeInputError("Нужна заполненная книга .xlsx.");
            const bytes = await download(doc, workbookLimit);
            let value;
            try { value = parseWorkbook(bytes); } catch { throw new FeeInputError("Книга не прошла проверку формата, полей или сумм."); }
            if (Number(value.year) <= 2026) throw new FeeInputError("Исходные взносы за 2026 год защищены. Выберите следующий год.");
            const source = sourceFor(value);
            return {...value, protocolPath:source.path};
        },
        async feeProtocol(msg, version) {
            const source = sourceFor(version);
            const [owner, name] = env.REPOSITORY.split("/");
            const link = "https://" + owner + ".github.io/" + name + source.path;
            if (msg.document && /\.pdf$/i.test(msg.document.file_name || "")) {
                const bytes = await download(msg.document, 8 * 1024 * 1024);
                const hash = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
                if (hash !== source.digest) throw new FeeInputError("PDF отличается от утверждённой публичной копии.");
            } else if (msg.text?.trim() !== link && msg.text?.trim() !== source.path) {
                throw new FeeInputError("Пришлите утверждённый PDF или точную ссылку на него: " + link);
            }
            await verifyRepo(source);
        },
        async feeLedger() {
            const res = await http(ledger + ref, {headers});
            if (!res.ok) throw Error("Ledger unavailable");
            const file = await res.json();
            if (!file.sha || !file.content || file.encoding !== "base64") throw Error("Ledger unavailable");
            const value = JSON.parse(Buffer.from(file.content,"base64").toString("utf8"));
            if (!Array.isArray(value.versions) || !value.active) throw Error("Invalid ledger");
            return {sha:file.sha,value};
        },
        async feeCommit(expected, version, rollback) {
            if (!Number.isInteger(Number(version.year)) || Number(version.year) <= 2026)
                throw new FeeInputError("Этот год защищён от изменений.");
            const source = sourceFor(version);
            if (source.path !== version.protocolPath) throw new FeeInputError("Проверьте протокол.");
            await verifyRepo(source);
            const {sha,value} = await this.feeLedger();
            const archived = value.versions.find(v => v.id === version.id);
            if (archived && JSON.stringify(archived) === JSON.stringify(version) && value.active[version.year] === version.id) return;
            if (sha !== expected) throw new FeeInputError("Реестр изменился. Откройте управление заново и сравните версии.");
            if (rollback ? JSON.stringify(archived) !== JSON.stringify(version) : archived)
                throw new FeeInputError("Версия изменилась. Откройте управление заново.");
            if (!rollback) value.versions.push(version);
            value.active[version.year] = version.id;
            const json = JSON.stringify(value,null,2) + "\n";
            if (Buffer.byteLength(json) >= 1000000) throw new FeeInputError("Реестр достиг предела размера. Обратитесь к администратору.");
            const res = await http(ledger, {method:"PUT",headers,body:JSON.stringify({
                branch:env.BRANCH, sha, content:Buffer.from(json).toString("base64"), message:"Взносы СНТ за " + version.year
            })});
            if (!res.ok) throw Error("Commit not confirmed");
        }
    };
}
