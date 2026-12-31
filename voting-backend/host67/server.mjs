import {createServer} from 'node:http';
import {createHmac,timingSafeEqual} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const origin='https://gn9172212010-ai.github.io';
const privateData=/[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\d[ ()-]*){10,}|(?:паспорт|пароль|снилс)\s*[:№\d]/iu;
const normalize=x=>typeof x==='string'||Number.isSafeInteger(x)?String(x).trim().toUpperCase().replace(/^0+(?=\d)/,''):'';
const plotOK=x=>/^[0-9]{1,5}[А-ЯA-Z]?$/u.test(x);
const textOK=(x,n)=>typeof x==='string'&&x.trim().length>0&&x.trim().length<=n&&!privateData.test(x);
const idOK=x=>typeof x==='string'&&/^poll-[a-zA-Z0-9-]{8,80}$/.test(x);
const empty=()=>({active:null,polls:{}});
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const sign=(secret,id,plot)=>createHmac('sha256',secret).update(JSON.stringify([id,plot])).digest('hex').slice(0,32).toUpperCase().match(/.{8}/g).join('-');
class ApiError extends Error{constructor(status,msg){super(msg);this.status=status;}}
const fail=(status,msg)=>{throw new ApiError(status,msg)};
function info(p){return {pollId:p.id,question:p.question,options:p.options,createdAt:p.createdAt,eligibleCount:p.plots.length}}
function action(s,path,method,b,secret){
  if(method==='GET'&&path==='/polls/active'){
    const p=s.polls[s.active];return {active:p?.status==='active'?info(p):null};
  }
  if(method==='GET'&&path==='/polls/history'){
    return {history:Object.values(s.polls).filter(p=>p.status==='closed').sort((a,b)=>b.closedAt.localeCompare(a.closedAt)).map(p=>({...info(p),closedAt:p.closedAt,totalVotes:Object.keys(p.votes).length,options:p.options.map(o=>({...o,votes:Object.values(p.votes).filter(v=>v===o.id).length}))}))};
  }
  if(method==='POST'&&path==='/admin/polls'){
    if(!textOK(b.question,300)||!Array.isArray(b.options)||b.options.length<2||b.options.length>10||b.options.some(o=>!textOK(o,100)))fail(400,'Проверьте вопрос и варианты ответа');
    const question=b.question.trim(),options=b.options.map(o=>o.trim());
    if(new Set(options).size!==options.length)fail(400,'Варианты должны различаться');
    if(!Array.isArray(b.plots)||b.plots.length<1||b.plots.length>500)fail(400,'Нужен список участков');
    const plots=b.plots.map(normalize);
    if(plots.some(p=>!plotOK(p))||new Set(plots).size!==plots.length)fail(400,'Укажите уникальные номера участков');
    if(typeof b.requestId!=='string'||!/^[a-zA-Z0-9-]{8,80}$/.test(b.requestId))fail(400,'Неверный идентификатор запроса');
    const id='poll-'+b.requestId,opts=options.map((text,i)=>({id:'opt'+(i+1),text})),prior=s.polls[id];
    if(prior?.status==='active'&&prior.question===question&&JSON.stringify(prior.options)===JSON.stringify(opts)&&JSON.stringify(prior.plots)===JSON.stringify(plots))return {ok:true,pollId:id};
    if(prior||s.active!==null)fail(409,'Уже есть активное голосование или запрос использован');
    s.polls[id]={id,question,options:opts,plots,votes:{},createdAt:new Date().toISOString(),status:'active'};s.active=id;return {ok:true,pollId:id};
  }
  const m=path.match(/^\/admin\/polls\/(poll-[a-zA-Z0-9-]{8,80})\/(codes|close)$/);
  if(method==='POST'&&m){
    const [,id,op]=m,p=s.polls[id];
    if(op==='close'&&p?.status==='closed')return {ok:true};
    if(!p||p.status!=='active'||s.active!==id)fail(409,'Голосование закрыто или не найдено');
    if(op==='codes')return {ok:true,codes:p.plots.map(plotNumber=>({plotNumber,code:sign(secret,id,plotNumber)}))};
    p.status='closed';p.closedAt=new Date().toISOString();s.active=null;return {ok:true};
  }
  if(method==='POST'&&path==='/vote'){
    const pnum=normalize(b.plotNumber),id=b.pollId,option=b.optionId,code=typeof b.key==='string'?b.key.trim().toUpperCase():'';
    if(!plotOK(pnum)||!idOK(id)||!/^[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$/.test(code))fail(400,'Заполните все поля');
    const p=s.polls[id];
    if(!p||p.status!=='active'||s.active!==id)fail(400,'Голосование закрыто или не найдено');
    if(!p.plots.includes(pnum)||!equal(code,sign(secret,id,pnum)))fail(401,'Неверный номер участка или код');
    if(!p.options.some(o=>o.id===option))fail(400,'Неверный вариант ответа');
    if(Object.hasOwn(p.votes,pnum))fail(409,'С этого участка уже проголосовали');
    p.votes[pnum]=option;return {ok:true};
  }
  fail(404,'Неизвестный маршрут');
}
export async function postgresStore(pool){
  await pool.query("CREATE TABLE IF NOT EXISTS snt_voting_state (id integer PRIMARY KEY CHECK(id=1), payload jsonb NOT NULL)");
  await pool.query("INSERT INTO snt_voting_state(id,payload) VALUES(1,$1) ON CONFLICT DO NOTHING",[JSON.stringify(empty())]);
  return async function transaction(write,fn){
    const c=await pool.connect();
    try{
      await c.query('BEGIN');
      const {rows}=await c.query('SELECT payload FROM snt_voting_state WHERE id=1'+(write?' FOR UPDATE':''));
      if(rows.length!==1)throw Error('State unavailable');
      const s=rows[0].payload,result=fn(s);
      if(write)await c.query('UPDATE snt_voting_state SET payload=$1 WHERE id=1',[JSON.stringify(s)]);
      await c.query('COMMIT');return result;
    }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
  };
}
export function makeServer(transaction,adminKey,secret){
  if(typeof adminKey!=='string'||adminKey.length<32||typeof secret!=='string'||secret.length<32||adminKey===secret)throw Error('Independent secrets required');
  return createServer(async(req,res)=>{
    const send=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'Content-Type, X-Admin-Key','Access-Control-Allow-Methods':'GET, POST, OPTIONS'});res.end(JSON.stringify(body));};
    try{
      const path=new URL(req.url,'http://localhost').pathname.replace(/\/+$/,''),method=req.method;
      if(method==='OPTIONS')return send(200,{});
      if(method==='GET'&&path==='/health')return send(200,{ok:true});
      if(path.startsWith('/admin/')&&!equal(req.headers['x-admin-key'],adminKey))fail(401,'Неверный ключ администратора');
      let b={};
      if(method==='POST'){
        const chunks=[];let bytes=0;
        for await(const c of req){bytes+=c.length;if(bytes>65536)fail(413,'Слишком большой запрос');chunks.push(c);}
        if(bytes)try{b=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!b||typeof b!=='object'||Array.isArray(b))throw Error();}catch{fail(400,'Неверный запрос');}
      }
      const write=method==='POST'&&!path.endsWith('/codes');
      const result=await transaction(write,s=>action(s,path,method,b,secret));
      send(200,result);
    }catch(e){if(e instanceof ApiError)send(e.status,{error:e.message});else {console.error('Voting server:',e.code||e.name);send(500,{error:'Внутренняя ошибка сервера'});}}
  });
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const {DATABASE_URL,ADMIN_KEY,VOTING_CODE_SECRET,PORT='8080'}=process.env;
  if(!DATABASE_URL)throw Error('Database configuration missing');
  const {Pool}=await import('pg');
  const pool=new Pool({connectionString:DATABASE_URL,max:4});
  const server=makeServer(await postgresStore(pool),ADMIN_KEY,VOTING_CODE_SECRET);
  server.listen(Number(PORT),'0.0.0.0');
}
