import assert from "node:assert/strict";
import test from "node:test";
import {routeVoting,votingServices} from "./voting-flow.js";
import {menu} from "./menu.js";

function setup(authorized=true, configured=true) {
    const state = new Map(), sent=[], creates=[], closes=[], codes=[];
    let active=null, count=0;
    const store={get:k=>state.get(k),put:(k,v)=>state.set(k,v),delete:k=>state.delete(k),setAlarm(){}};
    const api={canManageVoting:()=>authorized,votingConfigured:configured,send:(_,text,buttons)=>sent.push({text,buttons}),
        ack(){},activePoll:()=>active,pollHistory:()=>[],
        createPoll(d){creates.push(d);active={pollId:"poll-one",question:d.question};},
        issueCodes:()=>[{plotNumber:"1",code:"CODE"}],sendCodes:(_,data)=>codes.push(data),closePoll(id){closes.push(id);active=null;}};
    const msg={chat:{id:101,type:"private"}};
    return {sent,creates,closes,codes,state,api,
        text:text=>routeVoting({update_id:++count,message:{...msg,text}},store,api),
        click:data=>routeVoting({update_id:++count,callback_query:{id:"x",message:msg,data}},store,api),
        key:()=>sent.at(-1).buttons[0][0].callback_data};
}
test("Voting manager needs confirmation for create and close; stale buttons do not mutate",async()=>{
    const s=setup();
    await s.text(menu.voting); await s.click(s.key()); await s.text("Покрасить ворота?");
    await s.text("За\nПротив\nВоздержался"); await s.text("1, 2, 3А"); const confirm=s.key();
    assert.equal(s.creates.length,0);
    await s.click(confirm); await s.click(confirm);
    assert.equal(s.creates.length,1);
    await s.text(menu.voting); await s.click(s.sent.at(-1).buttons[1][0].callback_data); assert.equal(s.codes.length,1);
    await s.text(menu.voting); await s.click(s.key()); const close=s.key();
    assert.equal(s.closes.length,0);
    await s.click(close); await s.click(close);
    assert.deepEqual(s.closes,["poll-one"]);
});
test("Unauthorized and unconfigured commands do not publish",async()=>{
    for(const s of [setup(false),setup(true,false)]){
        await s.text(menu.voting);
        assert.equal(s.creates.length,0);
        assert.equal(s.state.size,0);
    }
});
test("Reject duplicate options, private data and cancellation",async()=>{
    const s=setup();
    await s.text(menu.voting); await s.click(s.key()); await s.text("Почта name@example.com");
    assert.equal(s.state.get("voting").stage,"question");
    await s.text("Вопрос"); await s.text("Да\nДа");
    assert.equal(s.state.get("voting").stage,"options");
    await s.text("Да\nНет"); await s.text("1,1"); assert.equal(s.state.get("voting").stage,"plots"); await s.text("1,2"); const confirm=s.key();
    await s.text("/cancel");await s.click(confirm);
    assert.equal(s.creates.length,0);
});
test("API secret sent only to configured HTTPS gateway administrative routes",async()=>{
    const calls=[];
    const http=async(url,opts)=>{calls.push({url,opts});return new Response(JSON.stringify({ok:true,active:null,pollId:"x"}));};
    const bad=votingServices({VOTING_API_URL:"https://bad.example",VOTING_ADMIN_KEY:"test"},http);
    assert.equal(bad.votingConfigured,false);await assert.rejects(bad.activePoll());assert.equal(calls.length,0);
    const api=votingServices({VOTING_API_URL:"https://example.apigw.yandexcloud.net",VOTING_ADMIN_KEY:"test"},http);
    await api.activePoll();await api.createPoll({question:"?",options:["Да","Нет"],id:"id"});
    assert.equal(calls[0].opts.headers["X-Admin-Key"],undefined);
    assert.equal(calls[1].opts.headers["X-Admin-Key"],"test");
    assert.equal(calls[1].opts.redirect,"error");
});
test("Russian free-host technical domain allowed; lookalike and insecure hosts rejected",async()=>{
    const http=async()=>new Response(JSON.stringify({active:null}));
    const env={VOTING_ADMIN_KEY:"test"};
    assert.equal(votingServices({...env,VOTING_API_URL:"https://f123456.xsph.ru"},http).votingConfigured,true);
    assert.equal(votingServices({...env,VOTING_API_URL:"https://snt-vozdvizhenskoe-voting.host67.com"},http).votingConfigured,true);
    for (const url of ["https://snt-vozdvizhenskoe-voting.host67.com.evil.example","https://other.host67.com","https://f123456.xsph.ru.evil.example","http://f123456.xsph.ru","https://f123456.xsph.ru/extra"])
        assert.equal(votingServices({...env,VOTING_API_URL:url},http).votingConfigured,false);
});
