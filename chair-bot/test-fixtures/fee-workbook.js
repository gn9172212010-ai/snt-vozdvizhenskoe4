import { crc32 } from "node:zlib";

// Small uncompressed ZIP writer for synthetic XLSX inputs.
function zip(entries) {
    const local = [], central = [];
    let offset = 0;
    for (const [name, contents] of Object.entries(entries)) {
        const path = Buffer.from(name);
        const data = Buffer.from(contents);
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50);
        header.writeUInt16LE(20, 4);
        header.writeUInt32LE(crc32(data), 14);
        header.writeUInt32LE(data.length, 18);
        header.writeUInt32LE(data.length, 22);
        header.writeUInt16LE(path.length, 26);
        const index = Buffer.alloc(46);
        index.writeUInt32LE(0x02014b50);
        index.writeUInt16LE(20, 4);
        header.copy(index, 6, 4);
        index.writeUInt32LE(offset, 42);
        local.push(header, path, data);
        central.push(index, path);
        offset += header.length + path.length + data.length;
    }
    const index = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(central.length / 2, 8);
    end.writeUInt16LE(central.length / 2, 10);
    end.writeUInt32LE(index.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, index, end]);
}

function encode(value) {
    return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function makeFeeWorkbook({ overrides = {}, formula, extraFile } = {}) {
    const rows = [
        ["Год", 2027],
        ["Дата начала", "2027-01-01"],
        ["Номер протокола ОСС", "1/27"],
        ["Дата протокола", "2026-12-01"],
        ["Общий итог, ₽", 70000],
        ["Участок", "Годовая сумма, ₽", "Периодичность", "Квартальная сумма, ₽"],
        ...Array.from({ length: 70 }, (_, i) => [i + 1, 1000, "ежеквартально", 250]),
    ];
    const sheet = rows.map((row, rowIndex) => {
        const cells = row.map((initialValue, column) => {
            const ref = "ABCD"[column] + (rowIndex + 1);
            const value = Object.hasOwn(overrides, ref) ? overrides[ref] : initialValue;
            if (value === null) return "";
            if (ref === formula) return `<c r="${ref}"><f>500+500</f><v>1000</v></c>`;
            if (typeof value === "number") return `<c r="${ref}"><v>${value}</v></c>`;
            return `<c r="${ref}" t="inlineStr"><is><t>${encode(value)}</t></is></c>`;
        });
        return `<row r="${rowIndex + 1}">${cells.join("")}</row>`;
    }).join("");
    const namespace = "http://schemas.openxmlformats.org";
    const spreadsheet = namespace + "/spreadsheetml/2006/main";
    const relationships = namespace + "/package/2006/relationships";
    const office = namespace + "/officeDocument/2006/relationships";
    const entries = {
        "[Content_Types].xml": `<Types xmlns="${namespace}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
        "_rels/.rels": `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
        "xl/workbook.xml": `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="Взносы" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
        "xl/worksheets/sheet1.xml": `<worksheet xmlns="${spreadsheet}"><sheetData>${sheet}</sheetData></worksheet>`,
    };
    if (extraFile) entries[extraFile] = "test";
    return zip(entries);
}
