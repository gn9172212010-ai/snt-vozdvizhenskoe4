import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { routeFees } from "./fee-flow.js";
import { feeServices } from "./fee-services.js";
import { parseWorkbook } from "./fee-workbook.js";
import { makeFeeWorkbook } from "./test-fixtures/fee-workbook.js";

function fixture() {
    const book = makeFeeWorkbook(), parsed = parseWorkbook(book);
    const pdf = Buffer.from("%PDF-synthetic-approved");
    const hash = createHash("sha256").update(pdf).digest("hex");
    const source = {year:parsed.year,title:parsed.protocol,path:"/docs/protocols/test.pdf",blob:"testblob",digest:hash};
    const old = {...parsed,id:"old",protocolPath:source.path};
    let value = {active:{[parsed.year]:old.id},versions:[old]}, revision = 1, count = 0, step = 0;
    const documents = {book,pdf,wrong:Buffer.from("%PDF-unapproved")}, messages = [], storage = new Map();
    async function http(url, options={}) {
        if (url.endsWith("/getFile")) {
            const id = JSON.parse(options.body).file_id;
            return Response.json({result:{file_path:id,file_size:documents[id].length}});
        }
        if (url.startsWith("https://api.telegram.org/file/")) return new Response(documents[url.split("/").at(-1)]);
        assert.ok(url.startsWith("https://api.github.com/repos/example/site/contents/"));
        if (url.includes("public/docs/protocols/test.pdf?ref=test")) return Response.json({sha:source.blob});
        assert.ok(url.includes("/src/data/fee-ledger.json"));
        if (options.method === "PUT") {
            const body=JSON.parse(options.body);
            assert.equal(body.sha,String(revision));
            assert.equal(body.branch,"test");
            value=JSON.parse(Buffer.from(body.content,"base64")); revision++; count++;
            return Response.json({ok:true});
        }
        return Response.json({sha:String(revision),encoding:"base64",content:Buffer.from(JSON.stringify(value)).toString("base64")});
    }
    const api={...feeServices({REPOSITORY:"example/site",BRANCH:"test",BOT_TOKEN:"fixture"},http,[source]),
        canManageFees:id=>id===99, ack:async()=>{}, send:async(_,text,keys)=>messages.push({text,keys})};
    const store={get:async k=>structuredClone(storage.get(k)),put:async(k,v)=>storage.set(k,structuredClone(v)),setAlarm:async()=>{}};
    const send = (data, id=99) => routeFees({update_id:++step,message:{chat:{id},...data}},store,api);
    const click = callback => routeFees({update_id:++step,callback_query:{id:"tap",data:callback,message:{chat:{id:99}}}},store,api);
    const upload = (id,ext) => send({document:{file_name:"test."+ext,file_id:id,file_size:documents[id].length}});
    return {api,send,click,upload,messages,source,old,store,get value(){return value},get count(){return count},advance(){revision++}};
}

test("fee upload, approved PDF, preview, explicit confirmation, archive and rollback",async()=>{
    const f=fixture();
    await f.send({text:"💳 Управление взносами"},12);
    assert.equal(await f.store.get("fees"),undefined);
    await f.send({text:"/fees"});
    await f.upload("book","xlsx");
    await f.upload("wrong","pdf");
    assert.match(f.messages.at(-1).text,/отличается/);
    assert.equal((await f.store.get("fees")).stage,"protocol");
    await f.upload("pdf","pdf");
    assert.match(f.messages.at(-1).text,/Предпросмотр/);
    assert.equal(f.count,0);
    const confirm=f.messages.at(-1).keys[0][0].callback_data;
    await f.click(confirm);
    await f.click(confirm);
    assert.equal(f.count,1);
    assert.equal(f.value.versions.length,2);
    assert.notEqual(f.value.active[f.old.year],"old");
    await f.send({text:"/fees_rollback "+f.old.year});
    await f.send({text:"1"});
    assert.match(f.messages.at(-1).text,/Предпросмотр отката/);
    await f.click(f.messages.at(-1).keys[0][0].callback_data);
    assert.equal(f.count,2);
    assert.equal(f.value.versions.length,2);
    assert.equal(f.value.active[f.old.year],"old");
});

test("fee route rejects arbitrary URL, stale preview, stale buttons and protected year",async()=>{
    const f=fixture();
    await f.send({text:"/fees"});
    await f.upload("book","xlsx");
    await f.send({text:"https://unknown.invalid/file.pdf"});
    assert.match(f.messages.at(-1).text,/точную ссылку/);
    await f.send({text:f.source.path});
    const confirm=f.messages.at(-1).keys[0][0].callback_data;
    f.advance();
    await f.click(confirm);
    assert.match(f.messages.at(-1).text,/Реестр изменился/);
    await f.send({text:"/cancel"});
    await f.click(confirm);
    assert.equal(f.count,0);
    await assert.rejects(f.api.feeCommit("2",{...f.old,year:2026},true),/защищён/);
});
