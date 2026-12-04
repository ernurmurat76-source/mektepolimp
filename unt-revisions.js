'use strict';
const {createHash,randomUUID}=require('node:crypto');
const MAX_EDITS=6000,MAX_TEXT=16000,MAX_OPTION=4000,MAX_BODY=24*1024*1024;
const eligible="exam_type='unt' AND grade=11 AND draft=false AND assessment_id=''";
const schema=`CREATE TABLE IF NOT EXISTS unt_question_revisions (
  id uuid PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(),
  rolled_back_at timestamptz, edits jsonb NOT NULL
)`;
class RevisionError extends Error {
  constructor(status,message){super(message);this.status=status}
}
const fail=(status,message)=>{throw new RevisionError(status,message)};
const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const only=(x,keys)=>plain(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const normalize=s=>s.normalize('NFC').replace(/\r\n?/g,'\n').trim();
const stem=s=>normalize(s).replace(/\s+/gu,' ').toLocaleLowerCase('kk');
function strings(x,n){return typeof x==='string'&&x.length<=n&&!x.includes('\0')}
function qa(x,good){
  if(!strings(x.text,MAX_TEXT)||!normalize(x.text)||!Array.isArray(x.options)||![4,5].includes(x.options.length)||
      !x.options.every(v=>strings(v,MAX_OPTION)&&normalize(v))||!Number.isInteger(x.correct)||x.correct<0||x.correct>=x.options.length)return false;
  return !good||(![x.text,...x.options].some(v=>v.includes('\ufffd'))&&new Set(x.options.map(stem)).size===x.options.length);
}
const qaKeys=['text','options','correct'];
const beforeKeys=[...qaKeys,'subject','points','imageUrl','imageSource'];
const order=x=>[x.subject,normalize(x.text),x.options.map(normalize),x.correct,x.points,normalize(x.imageUrl),normalize(x.imageSource)];
const signature=x=>JSON.stringify(order(x));
const stemId=x=>JSON.stringify([x.subject,stem(x.text)]);
const fromRow=q=>({subject:q.subject,text:q.text,options:q.options,correct:q.correct,points:q.points,imageUrl:q.image_url,imageSource:q.image_source});
const newQA=x=>({text:normalize(x.text),options:x.options.map(normalize),correct:x.correct});
const title=x=>Array.from(x).slice(0,300).join('');
function payload(data,subjects){
  if(!only(data,['schemaVersion','edits'])||data.schemaVersion!==1||!Array.isArray(data.edits)||data.edits.length<1||data.edits.length>MAX_EDITS)
    fail(400,'Файл пішімі дұрыс емес немесе сұрақ саны шектен асты.');
  let i=0;
  for(const edit of data.edits){
    i+=1;
    if(!only(edit,['before','after'])||!only(edit.before,beforeKeys)||!only(edit.after,qaKeys)||
       !subjects.has(edit.before.subject)||![1,2].includes(edit.before.points)||
       !strings(edit.before.imageUrl,4000)||!strings(edit.before.imageSource,4000)||
       !qa(edit.before,false)||!qa(edit.after,true)||edit.before.options.length!==edit.after.options.length)
      fail(400,`№${i}: сұрақ пішімі, пәні немесе жауабы дұрыс емес.`);
  }
  return data.edits;
}
function sameStoredQA(a,b){
  return a.text===b.text&&a.correct===b.correct&&JSON.stringify(a.options)===JSON.stringify(b.options);
}
function duplicateGuard(bank,plan){
  const changed=new Set(plan.map(x=>x.id));
  const fixed=new Set(bank.filter(q=>!changed.has(q.id)).map(q=>stemId(fromRow(q))));
  for(let i=0;i<plan.length;i++){
    const k=stemId(plan[i].after);
    if(fixed.has(k))fail(409,`№${i+1}: осы пәнде бірдей сұрақ мәтіні бар.`);
    fixed.add(k);
  }
}
function makePlan(bank,edits){
  const keys=new Map(),counts=new Map();
  for(const q of bank){
    const row=fromRow(q),sk=stemId(row);
    counts.set(sk,(counts.get(sk)||0)+1);
    if(!qa(row,false))continue;
    const k=signature(row),acc=keys.get(k)||[];
    acc.push(q);keys.set(k,acc);
  }
  const picked=new Set(),plan=edits.map((e,i)=>{
    const list=keys.get(signature(e.before))||[];
    if(list.length!==1)fail(409,`№${i+1}: бастапқы сұрақ бірмәнді табылмады немесе өзгерген.`);
    const {id}=list[0],before=fromRow(list[0]),after={...before,...newQA(e.after)};
    if(picked.has(id))fail(400,`№${i+1}: бір сұрақ бірнеше рет түзетілмек.`);
    picked.add(id);
    if(sameStoredQA(before,after))fail(400,`№${i+1}: өзгеріс жоқ.`);
    return {id,before,after,originalMultiplicity:counts.get(stemId(before))};
  });
  duplicateGuard(bank,plan);
  return plan;
}
function planStamp(plan){
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}
function preview(plan){
  const subjects={};
  for(const {after} of plan)subjects[after.subject]=(subjects[after.subject]||0)+1;
  return {count:plan.length,subjects,stamp:planStamp(plan),examples:plan.slice(0,8).map(e=>({subject:e.before.subject,before:title(e.before.text),after:title(e.after.text)}))};
}
async function assertSnapshots(c,ids){
  // Modern attempts store a full immutable question list at start. Never edit an
  // item if an older attempt still needs to resolve it from the current bank.
  const r=await c.query(`SELECT 1 FROM attempts a
    WHERE a.question_ids ?| $1::text[]
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(a.question_ids)='array' THEN a.question_ids ELSE '[]'::jsonb END) ref(id)
        WHERE ref.id=ANY($1::text[])
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.question_snapshot)='array' THEN a.question_snapshot ELSE '[]'::jsonb END) snap(q)
            WHERE snap.q->>'id'=ref.id AND jsonb_typeof(snap.q->'text')='string'
              AND jsonb_typeof(snap.q->'options')='array' AND jsonb_typeof(snap.q->'correct')='number'
              AND jsonb_typeof(snap.q->'points')='number' AND snap.q->>'grade'='11'
              AND jsonb_typeof(snap.q->'subject')='string'
          )
      ) LIMIT 1`,[ids]);
  if(r.rows.length)fail(409,'Кемінде бір сынақта бастапқы сұрақ нұсқасы жоқ. Қор өзгертілген жоқ.');
}
const bankSql=`SELECT id,subject,text,options,correct,points,image_url,image_source FROM questions WHERE ${eligible}`;
async function withTransaction(pool,write,work){
  const c=await pool.connect();
  try{
    await c.query(write?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await c.query("SET LOCAL lock_timeout = '5s'");
    await c.query("SET LOCAL statement_timeout = '30s'");
    if(write)await c.query('LOCK TABLE questions IN SHARE ROW EXCLUSIVE MODE');
    const result=await work(c);
    await c.query('COMMIT');return result;
  }catch(e){
    try{await c.query('ROLLBACK')}catch{}
    if(['55P03','40001','40P01','57014'].includes(e.code))fail(409,'Қор бос емес немесе өзгерді. Файлды қайта тексеріңіз.');
    throw e;
  }finally{c.release()}
}
async function update(c,plan){
  const x=plan.map(({id,after})=>({id,text:after.text,options:after.options,correct:after.correct}));
  const r=await c.query(`UPDATE questions q SET text=u.text,options=u.options,correct=u.correct
    FROM jsonb_to_recordset($1::jsonb) AS u(id text,text text,options jsonb,correct int)
    WHERE u.id=q.id AND q.exam_type='unt' AND q.grade=11 AND q.draft=false AND q.assessment_id=''`,[JSON.stringify(x)]);
  if(r.rowCount!==plan.length)fail(409,'Қор өзгерген. Ешқандай сұрақ жаңартылмады.');
}
async function applyBatch(pool,data,subjects,stamp){
  const edits=payload(data,subjects),write=stamp!==undefined;
  if(write&&(typeof stamp!=='string'||!/^[a-f0-9]{64}$/.test(stamp)))fail(400,'Алдымен файлды тексеріңіз.');
  return withTransaction(pool,write,async c=>{
    const plan=makePlan((await c.query(bankSql)).rows,edits);
    if(write&&planStamp(plan)!==stamp)fail(409,'Тексерілген пакет өзгерген. Файлды қайта тексеріңіз.');
    await assertSnapshots(c,plan.map(e=>e.id));
    if(!write)return preview(plan);
    const id=randomUUID();
    await c.query('INSERT INTO unt_question_revisions(id,edits) VALUES($1,$2::jsonb)',[id,JSON.stringify(plan)]);
    await update(c,plan);
    return {id,count:plan.length};
  });
}
async function history(pool){
  const r=await pool.query('SELECT id,applied_at,rolled_back_at,jsonb_array_length(edits) AS count FROM unt_question_revisions ORDER BY applied_at DESC LIMIT 30');
  return {revisions:r.rows};
}
function rollbackPlan(bank,revisions){
  const byId=new Map(bank.map(r=>[r.id,fromRow(r)]));
  const plan=revisions.map(({id,before,after,originalMultiplicity})=>{
    const current=byId.get(id);
    if(!current||JSON.stringify(order(current))!==JSON.stringify(order(after))||!sameStoredQA(current,after))
      fail(409,'Қор кейін өзгертілген. Бұл пакетті кері қайтару қауіпсіз емес.');
    return {id,before:after,after:before,originalMultiplicity};
  });
  // Allow the duplicate multiplicity that was already present at apply, but
  // guard against new outside collisions that make this rollback unsafe.
  const changed=new Set(plan.map(x=>x.id)),restoredCounts=new Map();
  for(const row of bank.filter(r=>!changed.has(r.id)).map(fromRow).concat(plan.map(p=>p.after))){
    const key=stemId(row);restoredCounts.set(key,(restoredCounts.get(key)||0)+1);
  }
  if(plan.some(x=>restoredCounts.get(stemId(x.after))>x.originalMultiplicity))
    fail(409,'Осы аралықта бірдей сұрақ қосылған. Кері қайтару қауіпсіз емес.');
  return plan;
}
async function rollback(pool,id){
  if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))fail(400,'Пакет нөмірі жарамсыз.');
  return withTransaction(pool,true,async c=>{
    const log=(await c.query('SELECT edits,rolled_back_at FROM unt_question_revisions WHERE id=$1 FOR UPDATE',[id])).rows[0];
    if(!log||log.rolled_back_at)fail(404,'Белсенді пакет табылмады.');
    const plan=rollbackPlan((await c.query(bankSql)).rows,log.edits);
    await assertSnapshots(c,plan.map(x=>x.id));
    await update(c,plan);
    await c.query('UPDATE unt_question_revisions SET rolled_back_at=now() WHERE id=$1',[id]);
    return {id,count:plan.length};
  });
}
async function readJson(req){
  const chunks=[];let n=0;
  // Keep the response connection intact even for over-limit bodies without
  // storing any more bytes; validate JSON only below the cap.
  for await(const chunk of req){n+=chunk.length;if(n<=MAX_BODY)chunks.push(chunk)}
  if(n>MAX_BODY)fail(413,'Файл 24 МиБ шегінен үлкен.');
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}
  catch{fail(400,'JSON файлын оқи алмадым.')}
}
async function handle({req,res,url,pool,out,subjects}){
  const pref='/api/admin/unt/question-revisions';
  if(url.pathname!==pref&&!url.pathname.startsWith(pref+'/'))return false;
  res.setHeader('Cache-Control','no-store');
  try{
    let result;
    if(req.method==='GET'&&url.pathname===pref)result=await history(pool);
    else if(req.method==='POST'&&url.pathname===pref+'/preview')result=await applyBatch(pool,await readJson(req),subjects);
    else if(req.method==='POST'&&url.pathname===pref+'/apply'){
      const b=await readJson(req);
      if(!only(b,['package','stamp'])||typeof b.stamp!=='string')fail(400,'Алдымен файлды тексеріңіз.');
      result=await applyBatch(pool,b.package,subjects,b.stamp);
    }
    else if(req.method==='POST'&&url.pathname===pref+'/rollback'){
      const b=await readJson(req);
      if(!only(b,['id']))fail(400,'Пакет нөмірі жарамсыз.');
      result=await rollback(pool,b.id);
    }
    else fail(404,'Әрекет табылмады.');
    out(res,200,result);
  }catch(e){
    if(e instanceof RevisionError)out(res,e.status,{error:e.message});
    else {
      // Avoid logging DB errors that could contain a question or answer.
      out(res,500,{error:'Қорды жаңарту орындалмады. Пакеттер тізімін тексеріңіз.'});
    }
  }
  return true;
}
module.exports={schema,handle,applyBatch,rollback,history,makePlan,payload,RevisionError};
