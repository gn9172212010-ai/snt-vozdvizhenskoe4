import { Buffer } from "node:buffer";
import { inflateRawSync } from "node:zlib";
import sax from "sax";

export const workbookLimit = 96 * 1024;
const allowed = /^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/(?:app|core)\.xml|xl\/(?:workbook|styles|sharedStrings)\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/theme\/theme1\.xml|xl\/worksheets\/sheet1\.xml)$/;
function requireValue(condition, message) {
    if (!condition) throw Error(message);
}
function archive(input) {
    const bytes = Buffer.from(input);
    const end = bytes.length - 22;
    const invalid = "Нужна обычная книга XLSX, сохранённая по шаблону.";
    requireValue(end >= 0 && bytes.length <= workbookLimit && bytes.readUInt32LE(end) === 0x06054b50, invalid);
    const count = bytes.readUInt16LE(end + 10), directory = bytes.readUInt32LE(end + 16);
    requireValue(count > 0 && count <= 16 && directory + bytes.readUInt32LE(end + 12) === end, invalid);
    const files = new Map();
    let cursor = directory, total = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let i = 0; i < count; i++) {
        requireValue(cursor + 46 <= end && bytes.readUInt32LE(cursor) === 0x02014b50, invalid);
        const nameLength = bytes.readUInt16LE(cursor + 28);
        const name = bytes.toString("utf8", cursor + 46, cursor + 46 + nameLength);
        requireValue(allowed.test(name) && !files.has(name), "Обнаружен лишний файл, макрос, вложение или дополнительный лист.");
        const size = bytes.readUInt32LE(cursor + 24), packed = bytes.readUInt32LE(cursor + 20);
        const method = bytes.readUInt16LE(cursor + 10), offset = bytes.readUInt32LE(cursor + 42);
        total += size;
        requireValue(!((bytes.readUInt16LE(cursor + 8)) & 1) && [0,8].includes(method) &&
            size > 0 && size <= 128 * 1024 && total <= 384 * 1024 && offset + 30 <= directory &&
            bytes.readUInt32LE(offset) === 0x04034b50, invalid);
        const start = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
        requireValue(start + packed <= directory && bytes.readUInt16LE(offset + 8) === method &&
            bytes.toString("utf8", offset + 30, offset + 30 + bytes.readUInt16LE(offset + 26)) === name, invalid);
        const compressed = bytes.subarray(start, start + packed);
        const data = method === 8 ? inflateRawSync(compressed, { maxOutputLength: size }) : compressed;
        requireValue(data.length === size, invalid);
        files.set(name, decoder.decode(data));
        cursor += 46 + nameLength + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
    }
    requireValue(cursor === end && files.has("xl/worksheets/sheet1.xml") && files.has("xl/workbook.xml") &&
        files.has("[Content_Types].xml") && files.has("xl/_rels/workbook.xml.rels") && files.has("_rels/.rels"), invalid);
    return files;
}

function visit(xml, onOpen = () => {}, onText = () => {}, onClose = () => {}) {
    requireValue(!/<!DOCTYPE|<!ENTITY/i.test(xml), "Объявления XML-сущностей не разрешены.");
    const parser = sax.parser(true);
    const path = [];
    parser.onopentag = tag => {
        path.push(tag.name.split(":").pop());
        requireValue(path.length < 40 && !["f","formula","definedName","externalReference","hyperlink"].includes(path.at(-1)),
            "Вставьте значения вместо формул, ссылок и именованных выражений.");
        requireValue(tag.attributes.TargetMode !== "External", "Внешние ссылки в книге не разрешены.");
        onOpen(path, tag.attributes);
    };
    parser.ontext = text => onText(path, text);
    parser.oncdata = parser.ontext;
    parser.onclosetag = () => { onClose(path); path.pop(); };
    parser.write(xml).close();
}

function cellsFrom(files) {
    const shared = [], cells = new Map();
    let sheets = 0;
    for (const [name, xml] of files) {
        if (name === "xl/sharedStrings.xml" || name === "xl/worksheets/sheet1.xml") continue;
        visit(xml, (path, attrs) => {
            if (name === "xl/workbook.xml" && path.at(-1) === "sheet") {
                sheets++;
                requireValue(!attrs.state || attrs.state === "visible", "Лист должен быть видимым.");
            }
            requireValue(!Object.values(attrs).some(s => /macroenabled|vbaproject/i.test(s)), "Макросы не разрешены.");
        });
    }
    requireValue(sheets === 1, "В книге должен быть один лист.");
    if (files.has("xl/sharedStrings.xml")) {
        visit(files.get("xl/sharedStrings.xml"), path => {
            if (path.at(-1) === "si") shared.push("");
        }, (path, value) => {
            if (path.at(-1) === "t" && shared.length) shared[shared.length - 1] += value;
        });
    }
    let ref = null, type, value;
    visit(files.get("xl/worksheets/sheet1.xml"), (path, attrs) => {
        if (path.at(-1) !== "c") return;
        ref = attrs.r; type = attrs.t || "n"; value = "";
        requireValue(path.slice(-4).join("/") === "worksheet/sheetData/row/c" && /^[A-D](?:[1-9]|[1-6]\d|7[0-6])$/.test(ref) &&
            !cells.has(ref) && ["n","s","inlineStr"].includes(type), "В таблице лишние, повторные или неподдерживаемые ячейки.");
    }, (path, text) => {
        if (ref && (path.at(-1) === "v" || path.at(-1) === "t")) value += text;
    }, path => {
        if (path.at(-1) !== "c") return;
        if (type === "s") {
            requireValue(/^\d+$/.test(value) && Number(value) < shared.length, "Повреждена текстовая ячейка.");
            value = shared[Number(value)];
        }
        requireValue(value.length <= 90, "Слишком длинное значение ячейки.");
        cells.set(ref, value.trim()); ref = null;
    });
    return cells;
}

function iso(value) {
    // Excel may store an ISO-looking date as a numeric 1900-system serial.
    if (/^\d{5}$/.test(value)) value = new Date(Date.UTC(1899,11,30) + Number(value) * 86400000).toISOString().slice(0,10);
    requireValue(/^20\d\d-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(value)) &&
        new Date(value).toISOString().startsWith(value + "T"), "Укажите существующую дату ГГГГ-ММ-ДД.");
    return value;
}
function money(value, where) {
    requireValue(/^\d{1,9}(?:[.,]\d{1,2})?$/.test(value), "Проверьте сумму в ячейке " + where + " (рубли, до двух знаков).");
    const [rub, kop = ""] = value.split(/[.,]/);
    return Number(rub) * 100 + Number(kop.padEnd(2, "0"));
}
export function parseWorkbook(input) {
    requireValue(input?.byteLength > 0 && input.byteLength <= workbookLimit, "Допустим XLSX до 96 КиБ.");
    const files = archive(input);
    requireValue(!/date1904\s*=\s*["'](?:1|true)/i.test(files.get("xl/workbook.xml")), "Выберите стандартную систему дат Excel (1900).");
    const cells = cellsFrom(files);
    function take(ref) { const value = cells.get(ref) || ""; cells.delete(ref); return value; }
    const labels = ["Год", "Дата начала", "Номер протокола ОСС", "Дата протокола", "Общий итог, ₽"];
    labels.forEach((label, i) => requireValue(take("A" + (i + 1)) === label, "Сохраните структуру шаблона."));
    ["Участок","Годовая сумма, ₽","Периодичность","Квартальная сумма, ₽"].forEach((label,i) =>
        requireValue(take("ABCD"[i] + "6") === label, "Сохраните заголовки шаблона."));
    const yearText = take("B1");
    requireValue(/^20\d\d$/.test(yearText), "Введите четырёхзначный год.");
    const year = Number(yearText), effective = iso(take("B2")), number = take("B3"), date = iso(take("B4"));
    requireValue(year >= 2026 && year <= 2099 && String(year) === effective.slice(0,4) && date <= effective, "Проверьте год и даты решения.");
    requireValue(/^\d{1,4}(?:[/-]\d{1,4})?$/.test(number), "Укажите только номер протокола, без персональных данных.");
    const budgetKopecks = money(take("B5"), "B5"), seen = new Set(), rows = [];
    for (let i = 7; i <= 76; i++) {
        const raw = take("A" + i);
        const plot = /^46[аa]$/iu.test(raw) ? 46 : /^[1-9]\d?$/.test(raw) ? Number(raw) : 0;
        requireValue(plot > 0 && plot <= 70 && !seen.has(plot), "Пропуск, неверный номер или дубль участка в строке " + i);
        seen.add(plot);
        const annual = money(take("B" + i), "B" + i);
        const frequency = take("C" + i).toLowerCase(), amount = take("D" + i);
        requireValue(["ежеквартально", "ежегодно"].includes(frequency), "Проверьте периодичность в строке " + i);
        const period = frequency === "ежегодно" ? "annual" : "quarterly";
        const quarter = period === "quarterly" ? money(amount, "D" + i) : null;
        requireValue(period === "annual" ? !amount : annual === 4 * quarter, "Проверьте квартальную сумму в строке " + i);
        rows.push({ plot, annual, quarter, period });
    }
    requireValue([...cells.values()].every(v => !v), "Вне полей шаблона обнаружены данные.");
    requireValue(rows.reduce((sum,r) => sum + r.annual, 0) === budgetKopecks, "Годовые ставки не сходятся с указанным общим итогом.");
    return { year, effective, protocol: "Протокол ОСС № " + number + " от " + date, budgetKopecks, rows: rows.sort((a,b) => a.plot-b.plot) };
}
