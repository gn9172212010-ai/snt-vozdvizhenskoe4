// Одноразовый скрипт: создаёт три таблицы в базе данных YDB.
// Запускается один раз с компьютера (не в облаке), после того как заданы
// переменные окружения с доступом к базе (см. README.md, Шаг 3).
//
// Запуск:
//   YDB_ENDPOINT=... YDB_ACCESS_KEY_ID=... YDB_SECRET_ACCESS_KEY=... node create-tables.js

const { createDocumentClient } = require("./db.js");
const AWS = require("aws-sdk");

async function main() {
    // DocumentClient не умеет создавать таблицы — для этого нужен низкоуровневый
    // клиент DynamoDB (то же подключение, другой класс).
    createDocumentClient(); // проверит, что все переменные окружения заданы
    const dynamodb = new AWS.DynamoDB();

    const tables = [
        {
            TableName: "plots",
            AttributeDefinitions: [{ AttributeName: "plot_number", AttributeType: "S" }],
            KeySchema: [{ AttributeName: "plot_number", KeyType: "HASH" }],
            BillingMode: "PAY_PER_REQUEST"
        },
        {
            TableName: "polls",
            AttributeDefinitions: [{ AttributeName: "poll_id", AttributeType: "S" }],
            KeySchema: [{ AttributeName: "poll_id", KeyType: "HASH" }],
            BillingMode: "PAY_PER_REQUEST"
        },
        {
            TableName: "votes",
            AttributeDefinitions: [
                { AttributeName: "poll_id", AttributeType: "S" },
                { AttributeName: "plot_number", AttributeType: "S" }
            ],
            KeySchema: [
                { AttributeName: "poll_id", KeyType: "HASH" },
                { AttributeName: "plot_number", KeyType: "RANGE" }
            ],
            BillingMode: "PAY_PER_REQUEST"
        }
    ];

    for (const table of tables) {
        try {
            await dynamodb.createTable(table).promise();
            console.log(`Таблица создана: ${table.TableName}`);
        } catch (err) {
            if (err.code === "ResourceInUseException") {
                console.log(`Таблица уже существует, пропускаю: ${table.TableName}`);
            } else {
                throw err;
            }
        }
    }

    console.log("Готово.");
}

main().catch((err) => {
    console.error("Ошибка:", err);
    process.exit(1);
});
