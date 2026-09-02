// Загружает участки и хэши ключей (созданные generate-keys.js) в таблицу
// plots в базе YDB.
//
// Запуск:
//   YDB_ENDPOINT=... YDB_ACCESS_KEY_ID=... YDB_SECRET_ACCESS_KEY=... node load-plots.js

const fs = require("node:fs");
const { createDocumentClient } = require("./db.js");

async function main() {
    if (!fs.existsSync("plots-to-load.json")) {
        console.error("Не найден plots-to-load.json — сначала запусти generate-keys.js");
        process.exit(1);
    }

    const db = createDocumentClient();
    const records = JSON.parse(fs.readFileSync("plots-to-load.json", "utf-8"));

    for (const record of records) {
        await db.put({ TableName: "plots", Item: record }).promise();
        console.log(`Загружен участок: ${record.plot_number}`);
    }

    console.log(`Готово: загружено участков — ${records.length}`);
}

main().catch((err) => {
    console.error("Ошибка:", err);
    process.exit(1);
});
