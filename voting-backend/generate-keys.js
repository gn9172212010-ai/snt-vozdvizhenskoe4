// Генерирует по одному случайному ключу на каждый участок из списка.
//
// 1) Создай рядом файл plots.txt — по одному номеру участка на строку,
//    в точности как их называют в СНТ (может быть "1", "42", "17А" и т.д.):
//
//      1
//      2
//      17А
//      ...
//
// 2) Запусти:  node generate-keys.js
//
// На выходе два файла:
//   keys-for-printing.txt  — для печати и раздачи собственникам под роспись
//                            (единственная копия ключей в открытом виде!)
//   plots-to-load.json     — только хэши ключей, для загрузки в базу
//                            (load-plots.js), сами ключи отсюда не восстановить

const fs = require("node:fs");
const crypto = require("node:crypto");

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // без похожих символов (0/O, 1/I)

function randomKey() {
    let key = "";
    for (let i = 0; i < 8; i++) {
        key += ALPHABET[crypto.randomInt(ALPHABET.length)];
    }
    return `VOZD-${key.slice(0, 4)}-${key.slice(4, 8)}`;
}

function hashKey(rawKey) {
    return crypto.createHash("sha256").update(rawKey.trim().toUpperCase()).digest("hex");
}

function main() {
    if (!fs.existsSync("plots.txt")) {
        console.error(
            "Не найден файл plots.txt. Создай его рядом со скриптом — по одному номеру участка на строку."
        );
        process.exit(1);
    }

    const plotNumbers = fs
        .readFileSync("plots.txt", "utf-8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

    if (plotNumbers.length === 0) {
        console.error("Файл plots.txt пуст.");
        process.exit(1);
    }

    const printLines = ["Номер участка\tКлюч для голосования", "─".repeat(50)];
    const dbRecords = [];

    for (const plotNumber of plotNumbers) {
        const key = randomKey();
        printLines.push(`${plotNumber}\t${key}`);
        dbRecords.push({ plot_number: plotNumber, key_hash: hashKey(key) });
    }

    fs.writeFileSync("keys-for-printing.txt", printLines.join("\n"), "utf-8");
    fs.writeFileSync("plots-to-load.json", JSON.stringify(dbRecords, null, 2), "utf-8");

    console.log(`Готово: ${plotNumbers.length} ключей сгенерировано.`);
    console.log("→ keys-for-printing.txt — распечатать и раздать под роспись, затем удалить с компьютера.");
    console.log("→ plots-to-load.json — загрузить в базу через load-plots.js");
}

main();
