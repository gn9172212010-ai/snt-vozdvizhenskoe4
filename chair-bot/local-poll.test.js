import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLocalPoll, sampleText, sampleCaption } from "./local-poll.mjs";

test("polling entry point accepts only the editor's test fixtures and resumes without duplicate publications", async () => {
    const dir = mkdtempSync(join(tmpdir(), "snt-chair-test-"));
    const env = { SNT_TEST_DIR:dir, EDITOR_IDS:"123", BOT_TOKEN:"local-fixture", BOT_USERNAME:"fixture_bot" };
    const remaining = [], outgoing = [], polls = [];
    let next = 1, photoBytes, acceptedWebhook = "";
    const chat = {type:"private",id:123};
    const msg = (text, extra={}) => ({message:{chat,from:{id:123},text,...extra}});
    const click = data => ({callback_query:{id:"btn", message:{chat},from:{id:123},data}});
    const queue = payload => remaining.push({update_id:next++, ...payload});
    const button = (row, col) => outgoing.at(-1).reply_markup.inline_keyboard[row][col].callback_data;
    const photo = {file_id:"synthetic-file",file_unique_id:"issued-by-fixture",file_size:100};
    const ok = result => Response.json({ok:true,result});
    async function http(url, options={}) {
        assert.equal(new URL(url).origin, "https://api.telegram.org");
        if (url.includes("/file/bot")) return new Response(photoBytes);
        const method = new URL(url).pathname.split("/").at(-1);
        const body = options.body instanceof FormData ? options.body : JSON.parse(options.body);
        switch(method) {
            case "getMe": return ok({id:200,is_bot:true,username:"fixture_bot"});
            case "getWebhookInfo": return ok({url:acceptedWebhook});
            case "getUpdates": polls.push(body.offset); return ok(remaining.splice(0));
            case "sendPhoto":
                if (body instanceof FormData) photoBytes = new Uint8Array(await body.get("photo").arrayBuffer());
                return ok({photo:[photo]});
            case "getFile": return ok({file_path:"photos/local.jpg",file_size:photoBytes.length});
            case "answerCallbackQuery": return ok(true);
            case "sendMessage": outgoing.push(body); return ok(true);
            default: assert.fail("Unexpected method " + method);
        }
    }
    let local;
    try {
        acceptedWebhook = "https://deployed.invalid/";
        await assert.rejects(openLocalPoll(env,http));
        acceptedWebhook = "";
        local = await openLocalPoll(env,http);
        await assert.rejects(openLocalPoll(env,http));
        queue(msg(sampleText,{from:{id:444}}));
        queue(msg(sampleText,{chat:{type:"group",id:123}}));
        await local.poll();
        assert.equal(outgoing.length,0);
        queue(msg("Произвольный черновик"));
        await local.poll();
        assert.match(outgoing.at(-1).text,/текстового теста/);
        queue(msg(sampleText)); await local.poll();
        queue(click(button(0,0))); await local.poll();
        const confirm=button(0,0);
        assert.equal(readdirSync(join(dir,"posts")).length,0);
        local.close(); local=await openLocalPoll(env,http);
        queue(click(confirm)); await local.poll();
        assert.equal(polls.at(-1),next-1);
        queue(click(confirm)); await local.poll();
        queue(msg(undefined,{photo:[photo],caption:sampleCaption})); await local.poll();
        assert.match(outgoing.at(-1).text,/Получите образец/);
        queue(msg("/sample")); await local.poll();
        queue(msg(undefined,{photo:[photo],caption:sampleCaption,forward_origin:{type:"user"}})); await local.poll();
        queue(click(button(0,1))); await local.poll();
        queue(click(button(0,0))); await local.poll();
        const posts = readdirSync(join(dir,"posts")).map(file=>JSON.parse(readFileSync(join(dir,"posts",file),"utf8")));
        assert.deepEqual(posts.map(p=>p.section).sort(),["announcements","news"]);
        const withImage=posts.find(p=>p.section==="announcements");
        assert.equal(withImage.photo,Buffer.from(photoBytes).toString("base64"));
        assert.equal(withImage.text,sampleCaption);
        assert.equal(posts.find(p=>p.section==="news").text,sampleText);
    } finally { local?.close(); rmSync(dir,{recursive:true,force:true}); }
});
