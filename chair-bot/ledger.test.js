import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Approved 2026 baseline stays complete and counts 46а once", async () => {
    const ledger = JSON.parse(await readFile(new URL("../src/data/fee-ledger.json", import.meta.url)));
    assert.equal(ledger.active["2026"], "2026-original");
    const baseline = ledger.versions.find(v => v.id === "2026-original");
    assert.equal(baseline.budgetKopecks, 51707500);
    assert.deepEqual(baseline.rows.map(r => r.plot), Array.from({ length: 70 }, (_, i) => i + 1));
    assert.equal(baseline.rows.reduce((sum, r) => sum + r.annual, 0), baseline.budgetKopecks);
    assert.ok(baseline.rows.every(r => r.quarter * 4 === r.annual));
    assert.deepEqual([1, 27, 46].map(plot => baseline.rows[plot - 1].annual), [650000, 1228500, 910000]);
});
