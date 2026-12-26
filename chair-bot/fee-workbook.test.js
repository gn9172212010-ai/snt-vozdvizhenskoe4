import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseWorkbook, workbookLimit } from "./fee-workbook.js";
import { makeFeeWorkbook } from "./test-fixtures/fee-workbook.js";

test("imports all 70 plots and normalizes the 46а alias", () => {
    const parsed = parseWorkbook(makeFeeWorkbook({ overrides: { A52: "46а" } }));
    assert.equal(parsed.year, 2027);
    assert.equal(parsed.effective, "2027-01-01");
    assert.equal(parsed.protocol, "Протокол ОСС № 1/27 от 2026-12-01");
    assert.equal(parsed.budgetKopecks, 7_000_000);
    assert.equal(parsed.rows.length, 70);
    assert.deepEqual(parsed.rows[45], { plot: 46, annual: 100000, quarter: 25000, period: "quarterly" });
});

test("accepts kopecks and annual-only rows", () => {
    const parsed = parseWorkbook(makeFeeWorkbook({
        overrides: { B5: "70000,01", B7: "1000,01", C7: "ежегодно", D7: null },
    }));
    assert.equal(parsed.budgetKopecks, 7_000_001);
    assert.deepEqual(parsed.rows[0], { plot: 1, annual: 100001, quarter: null, period: "annual" });
});

const invalidCases = [
    ["malformed year", { overrides: { B1: "2.027e3" } }, /четырёхзначный/],
    ["formula with cached result", { formula: "B7" }, /формул/],
    ["embedded VBA", { extraFile: "xl/vbaProject.bin" }, /макрос/],
    ["duplicate alias", { overrides: { A53: "46a" } }, /дубль/],
    ["missing plot", { overrides: { A8: null } }, /Пропуск/],
    ["fractional plot", { overrides: { A8: 2.5 } }, /номер/],
    ["out-of-range plot", { overrides: { A76: 71 } }, /номер/],
    ["fractional kopeck", { overrides: { B7: 1000.001 } }, /B7/],
    ["incorrect declared total", { overrides: { B5: 70001 } }, /общим итогом/],
    ["incorrect quarter amount", { overrides: { D7: 249.99 } }, /квартальную сумму/],
    ["annual row with quarterly amount", { overrides: { C7: "ежегодно" } }, /квартальную сумму/],
    ["unexpected payment period", { overrides: { C7: "ежемесячно" } }, /периодичность/],
    ["invalid calendar date", { overrides: { B2: "2027-02-29" } }, /существующую дату/],
    ["protocol dated after effective date", { overrides: { B4: "2027-01-02" } }, /год и даты/],
    ["personal text in protocol number", { overrides: { B3: "Имя Фамилия" } }, /персональных данных/],
];

for (const [label, options, error] of invalidCases) {
    test("rejects " + label, () => assert.throws(() => parseWorkbook(makeFeeWorkbook(options)), error));
}

test("rejects oversized files", () => {
    assert.throws(() => parseWorkbook(Buffer.alloc(workbookLimit + 1)), /96 КиБ/);
});

test("blank published template reaches missing-data validation", async () => {
    const bytes = await readFile(new URL("../public/docs/fee-template.xlsx", import.meta.url));
    assert.throws(() => parseWorkbook(bytes), /четырёхзначный год/);
});
