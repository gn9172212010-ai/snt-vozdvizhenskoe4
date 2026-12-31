import { menu, keyboard } from "./menu.js";
import { FeeInputError } from "./fee-services.js";

const button = (text, callback_data) => ({text,callback_data});
const ttl = 30 * 60000;
const format = n => n == null ? "—" : (n / 100).toLocaleString("ru-RU",{minimumFractionDigits:2}) + " ₽";
const amounts = r => r ? format(r.annual) + " / " + format(r.quarter) + (r.period === "annual" ? " (ежегодно)" : "") : "—";

function changes(current, version) {
    const rows = new Map((current?.rows || []).map(row => [String(row.plot),row]));
    const next = new Map(version.rows.map(row => [String(row.plot),row]));
    const plots = [...new Set([...rows.keys(),...next.keys()])].sort((a,b)=>Number(a)-Number(b));
    return plots.filter(p=>amounts(rows.get(p)) !== amounts(next.get(p)))
        .map(p => "№ " + p + ": " + amounts(rows.get(p)) + " → " + amounts(next.get(p)));
}

export async function routeFees(update, store, api) {
    const q = update.callback_query;
    const msg = q?.message || update.message;
    const chat = msg.chat.id;
    const command = (update.message?.text || "").trim();
    const action = q?.data || "";
    const archive = /^\/fees_rollback(?: (\d{4}))?$/.exec(command);
    const open = command === "/fees" || command === menu.fees || action === "fees:open";
    const request = open || !!archive || action.startsWith("fee:");
    if (!api.canManageFees?.(chat)) {
        if (request) {
            if(q) await api.ack(q.id);
            await api.send(chat,"У вас нет доступа к управлению взносами.");
        }
        return !!request;
    }
    let state = await store.get("fees");
    if (state?.expires <= Date.now()) state = null;
    const save = async (stage, fields={}) => {
        state = {...fields,stage,lastUpdate:update.update_id,expires:Date.now()+ttl};
        await store.setAlarm(state.expires);
        await store.put("fees",state);
    };
    if (!request && (!state || state.stage === "closed")) return false;
    if (state && update.update_id <= state.lastUpdate) return true;
    if ([menu.home, menu.back, menu.help, menu.news, menu.announcements, menu.photo].includes(command)) {
        await save("closed");
        return false;
    }
    if (command === menu.status) {
        const labels = {workbook:"ожидается XLSX", protocol:"ожидается протокол", select:"выбор архивной версии", confirm:"ожидается подтверждение"};
        await api.send(chat,"Взносы: " + (labels[state?.stage] || "нет открытого импорта"));
        return true;
    }
    if (q) await api.ack(q.id);
    const say = (text, keys) => api.send(chat,text,keys);
    const homeKeys = keyboard(api.canPublishPosts?.(chat) === true, true, false, api.canManageVoting?.(chat) === true);
    const id = crypto.randomUUID();
    async function preview(snapshot, version, rollback) {
        const { versions, active } = snapshot.value;
        const previous = versions.find(v => v.id === active[version.year]) ||
            versions.filter(v => v.year < version.year && active[v.year] === v.id)
                .sort((a,b) => b.year - a.year)[0];
        const lines = changes(previous,version);
        let page = (rollback ? "Предпросмотр отката" : "Предпросмотр взносов") + " за " + version.year +
            "\nСравнение с годом: " + (previous?.year || "—") + "\nДата действия: " + (previous?.effective || "—") + " → " + version.effective +
            "\nОснование: " + (previous?.protocol || "—") + " → " + version.protocol +
            "\nБюджет: " + format(previous?.budgetKopecks) + " → " + format(version.budgetKopecks) +
            "\nУчастков: " + version.rows.length + ". Изменений: " + lines.length + ". Год / квартал:";
        for (const line of lines) {
            if (page.length + line.length > 3300) { await say(page); page = ""; }
            page += "\n" + line;
        }
        await say(page,[[button("Подтверждаю", "fee:confirm:"+id),button("Отмена","fee:cancel:"+id)]]);
        await save("confirm",{id,sha:snapshot.sha,version,rollback});
    }
    try {
        if (open) {
            await say("Пришлите XLSX по шаблону. После него потребуется одобренный протокол. Для просмотра архива нажмите кнопку или введите /fees_rollback ГОД.",
                [[button("Архив и откат","fee:archive:"+id),button("Отмена","fee:cancel:"+id)]]);
            await save("workbook",{id});
        } else if (archive || (action === "fee:archive:"+state?.id && state?.stage === "workbook")) {
            const {value} = await api.feeLedger();
            const versions = value.versions.filter(v=>!archive?.[1] || String(v.year)===archive[1]);
            for(let i=0;i<versions.length;i+=12) await say(versions.slice(i,i+12).map((v,j)=>
                (i+j+1) + ". " + v.year + " · " + v.effective + " · " + v.protocol +
                (value.active[v.year] === v.id ? " · действует" : " · архив")).join("\n"));
            await say(versions.length ? "Введите порядковый номер архивной версии для предпросмотра отката или /cancel." : "Архив пуст. Для возврата — /fees.");
            await save("select",{ids:versions.map(v=>v.id)});
        } else if (command === menu.cancel || command === "/cancel" || command === "/start" || (state?.id && action === "fee:cancel:"+state.id)) {
            await save("closed");
            if (command === "/start") return false;
            await say("Управление взносами закрыто.", homeKeys);
        } else if (state?.stage === "confirm" && action === "fee:confirm:"+state.id) {
            await api.feeCommit(state.sha,state.version,state.rollback);
            await say("Версия взносов за " + state.version.year + " записана. Предыдущие версии доступны в архиве.", homeKeys);
            await save("closed");
        } else if (q) {
            await say("Эта кнопка недействительна. Откройте /fees для нового действия.");
        } else if (state?.stage === "workbook" && msg.document) {
            const version = await api.feeWorkbook(msg.document);
            await say("Пришлите утверждённую копию PDF или ссылку на официальный файл " + version.protocolPath);
            await save("protocol",{id,version:{...version,id}});
        } else if (state?.stage === "protocol") {
            await api.feeProtocol(msg,state.version);
            await preview(await api.feeLedger(),state.version,false);
        } else if (state?.stage === "select" && /^\d+$/.test(command)) {
            const snapshot = await api.feeLedger();
            const v = snapshot.value.versions.find(v=>v.id === state.ids[Number(command)-1]);
            if (!v || Number(v.year)<=2026 || v.id===snapshot.value.active[v.year])
                throw new FeeInputError("Выберите архивную версию после 2026 года.");
            await preview(snapshot,v,true);
        } else await say("Продолжите текущий шаг или введите /cancel.");
    } catch (error) {
        await say(error instanceof FeeInputError ? error.message : "Операция не подтверждена. Повторите текущий шаг или откройте /fees заново.");
    }
    return true;
}
