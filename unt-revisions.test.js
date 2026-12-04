'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {Readable}=require('node:stream');
const {applyBatch,rollback,history,handle,payload}=require('./unt-revisions');
const Subject='Қазақстан тарихы',subjects=new Set([Subject]);
const opts=['К','А','Б','Т'];
const example={id:'id-a',subject:Subject,text:'Бастапқы сұрақ?',options:opts,correct:0,points:2,image_url:'/uploads/source.png',image_source:'Дерек',exam_type:'unt',grade:11,draft:false,assessment_id:''};
const stable={...example,id:'id-b',text:'Өзгеріссіз сұрақ?',image_url:''};
const olympiad={...example,id:'olymp',exam_type:'olympiad'};
const otherGrade={...example,id:'grade10',grade:10};
const assignment={...example,id:'work',assessment_id:'other'};
const draft={...example,id:'draft',draft:true};
const happy={id:'attempt',question_ids:[example.id],question_snapshot:[{id:example.id,subject:Subject,grade:11,text:example.text,options:example.options,correct:example.correct,points:example.points}],score:2};
const expected={subject:Subject,text:example.text,options:opts,correct:0,points:2,imageUrl:example.image_url,imageSource:example.image_source};
const after={text:'Қай қорытынды берілген деректерге сай?',options:['Бірінші','Екінші','Үшінші','Төртінші'],correct:2};
const pkg={schemaVersion:1,edits:[{before:expected,after}]};
const copy=structuredClone;
function Fixture({questions=[example,stable,olympiad,otherGrade,assignment,draft],attempts=[happy],updateLimit=Infinity}={}){
  let db=copy({questions,attempts,logs:[]});const calls=[];
  const eligible=q=>q.exam_type==='unt'&&q.grade===11&&!q.draft&&!q.assessment_id;
  async function connect(){
    let pending,write;
    return {release(){calls.push('RELEASE')},async query(s,args=[]){
      calls.push(s);
      if(s.startsWith('BEGIN')){pending=copy(db);write=!s.includes('READ ONLY');return {rows:[]}}
      if(s==='COMMIT'){if(write)db=pending;return {rows:[]}}
      if(s==='ROLLBACK'||s.startsWith('SET LOCAL')||s.startsWith('LOCK TABLE'))return {rows:[]};
      if(s.startsWith('SELECT id,subject'))return {rows:pending.questions.filter(eligible)};
      if(s.startsWith('SELECT 1 FROM attempts')){const bad=pending.attempts.some(a=>a.question_ids.some(id=>args[0].includes(id)&&!a.question_snapshot.some(q=>q.id===id&&q.grade===11)));return {rows:bad?[{}]:[]}}
      if(s.startsWith('INSERT INTO unt_question_revisions')){pending.logs.push({id:args[0],edits:JSON.parse(args[1]),applied_at:'fixed',rolled_back_at:null});return {rows:[]}}
      if(s.startsWith('UPDATE questions q')){
        let rowCount=0;
        for(const u of JSON.parse(args[0])){const find=pending.questions.find(q=>q.id===u.id&&eligible(q));if(find&&rowCount<updateLimit){Object.assign(find,u);rowCount++}}
        return {rowCount,rows:[]};
      }
      if(s.startsWith('SELECT edits,'))return {rows:pending.logs.filter(x=>x.id===args[0])};
      if(s.startsWith('UPDATE unt_question_revisions')){pending.logs.find(x=>x.id===args[0]).rolled_back_at='fixed';return {rows:[]}}
      assert.fail('Unhandled fixture query: '+s);
    }};
  }
  return {connect,calls,recordAttempt(a){db.attempts.push(copy(a))},get questions(){return db.questions},get attempts(){return db.attempts},get logs(){return db.logs},async query(s){assert.match(s,/^SELECT id,applied_at/);return {rows:db.logs.map(({edits,...x})=>({...x,count:edits.length}))}}};
}
async function commit(f,p=pkg){const p0=await applyBatch(f,p,subjects);return applyBatch(f,p,subjects,p0.stamp)}
test('preview changes nothing and does not reveal keys; exact apply and rollback preserve unrelated rows/snapshots/meta',async()=>{
  const f=Fixture(),initial=copy(f.questions),pre=await applyBatch(f,pkg,subjects);
  assert.equal(pre.count,1);assert.equal(pre.subjects[Subject],1);assert.deepEqual(f.questions,initial);
  assert(!JSON.stringify(pre).includes('"correct"'));assert(!JSON.stringify(pre).includes('Бірінші'));
  const result=await applyBatch(f,pkg,subjects,pre.stamp);
  assert.equal(result.count,1);assert.deepEqual(f.questions,[{...example,...after},...initial.slice(1)]);assert.deepEqual(f.attempts,[happy]);
  const list=await history(f);assert.equal(list.revisions.length,1);assert.equal(list.revisions[0].count,1);assert(!JSON.stringify(list).includes('"correct"'));
  await rollback(f,result.id);assert.deepEqual(f.questions,initial);assert.deepEqual(f.attempts,[happy]);
  await assert.rejects(rollback(f,result.id),{status:404});
});
test('scope and normalized duplicate, stale source, stale preview and invalid payload',async()=>{
  const f=Fixture();
  const snap=await applyBatch(f,pkg,subjects);
  const proposal=copy(pkg);proposal.edits[0].after.text=stable.text;
  await assert.rejects(applyBatch(f,proposal,subjects),{status:409});
  await assert.rejects(applyBatch(f,pkg,subjects,'0'.repeat(64)),{status:409});
  proposal.edits[0].after.options=['К','К','Б','Т'];
  assert.throws(()=>payload(proposal,subjects),{status:400});
  proposal.edits[0].after={...after,points:1};assert.throws(()=>payload(proposal,subjects),{status:400});
  proposal.edits[0].after={...after,options:[...after.options,'Ж']};assert.throws(()=>payload(proposal,subjects),{status:400});
  await applyBatch(f,pkg,subjects,snap.stamp);
  await assert.rejects(applyBatch(f,pkg,subjects,snap.stamp),{status:409});
  assert.equal(f.logs.length,1);
});
test('missing historical or active snapshot and duplicate full baseline identities cause no writes',async()=>{
  for(const q of [{...happy,question_snapshot:[]},{...happy,score:null,question_snapshot:[{...happy.question_snapshot[0],id:'other'}]}]){
    const f=Fixture({attempts:[q]});await assert.rejects(applyBatch(f,pkg,subjects),{status:409});assert.equal(f.logs.length,0);
  }
  const f=Fixture({questions:[example,{...example,id:'clone'}]});
  await assert.rejects(applyBatch(f,pkg,subjects),{status:409});assert.equal(f.logs.length,0);
});
test('transaction rolls back DB revision-log insert when update affects fewer rows, and unrelated snapshots are never written',async()=>{
  const f=Fixture({updateLimit:0}),pre=await applyBatch(f,pkg,subjects);
  await assert.rejects(applyBatch(f,pkg,subjects,pre.stamp),{status:409});
  assert.equal(f.logs.length,0);assert.deepEqual(f.questions[0],example);
  assert(f.calls.includes('ROLLBACK'));
  assert(f.calls.includes('LOCK TABLE questions IN SHARE ROW EXCLUSIVE MODE'));
  assert(!f.calls.some(s=>/^(UPDATE|DELETE|INSERT).*attempts/.test(s)));
});
test('rollback avoids clobbering another edit or adopting newly introduced duplicate',async()=>{
  const f=Fixture(),first=await commit(f);
  assert.equal(f.logs.length,1);
  const proposal=copy(pkg);proposal.edits[0].before={...expected,...after};
  proposal.edits[0].after={...after,text:'Кейін өзгерген сұрақ.'};
  const second=await commit(f,proposal);
  await assert.rejects(rollback(f,first.id),{status:409});
  await rollback(f,second.id);await rollback(f,first.id);
  assert.deepEqual(f.questions[0],example);

  const withOriginalDuplicate=Fixture({questions:[example,{...example,id:'id-x',correct:1}]});
  const withOrig=await commit(withOriginalDuplicate);
  await rollback(withOriginalDuplicate,withOrig.id);
  assert.deepEqual(withOriginalDuplicate.questions[0],example);
});
test('admin handler accepts only defined operations, returns no-store and refuses apply without preview stamp',async()=>{
  const f=Fixture(),route='/api/admin/unt/question-revisions';
  const simulate=async (part,body,method='POST')=>{
    let output;const headers={};
    const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.method=method;
    const seen=await handle({req,res:{setHeader:(k,v)=>headers[k]=v},url:new URL(route+part,'http://localhost'),pool:f,out:(_r,status,data)=>output={status,data},subjects});
    return {seen,output,headers};
  };
  const pre=await simulate('/preview',pkg);
  assert.equal(pre.output.status,200);assert.equal(pre.headers['Cache-Control'],'no-store');
  assert.equal((await simulate('/apply',{package:pkg})).output.status,400);
  assert.equal((await simulate('/unknown',{})).output.status,404);
  assert.equal((await simulate('/apply',{package:pkg,stamp:pre.output.data.stamp})).output.status,200);
});

test('server integration: unauthenticated and weak-config requests never hit the database',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');
  const source=fs.readFileSync(require.resolve('./server.js'),'utf8');
  const noStart=source.replace(/start\(\)\.catch\([^\n]+\);/,'module.exports={api};');
  assert.notEqual(noStart,source);
  async function harness(env){
    const context={require(name){if(name==='pg')return {Pool:class {constructor(){return Fixture()}}};return require(name)},module:{exports:{}},process:{env:{DATABASE_URL:'isolated-fixture',...env}},Buffer,__dirname,URL,console};
    vm.runInNewContext(noStart,context,{filename:'synthetic-server.js'});
    const invoke=async(path,body,token)=>{
      const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.method='POST';req.headers={authorization:token?'Bearer '+token:''};
      let status,result;const res={setHeader(){},writeHead(s){status=s},end(x){result=JSON.parse(x)}};
      await context.module.exports.api(req,res,new URL(path,'http://localhost'));
      return {status,result};
    };
    return invoke;
  }
  const root='/api/admin/unt/question-revisions/preview';
  const settings={ADMIN_PASSWORD:'isolated-test-secret',SESSION_SECRET:'isolated-synthetic-testing-session-key-0000'};
  const invoke=await harness(settings);
  assert.equal((await invoke(root,pkg)).status,401);
  const login=await invoke('/api/admin/login',{login:'admin',password:settings.ADMIN_PASSWORD});
  assert.equal(login.status,200);
  const passed=await invoke(root,pkg,login.result.token);assert.equal(passed.status,200);assert.equal(passed.result.count,1);
  const weak=await harness({ADMIN_PASSWORD:'short'});
  const weakLogin=await weak('/api/admin/login',{login:'admin',password:'short'});
  assert.equal((await weak(root,pkg,weakLogin.result.token)).status,503);
  const v=await harness({ADMIN_PASSWORD:settings.ADMIN_PASSWORD});
  const red=await v('/api/admin/login',{login:'admin',password:settings.ADMIN_PASSWORD});
  assert.equal((await v(root,pkg,red.result.token)).status,200);
  assert.equal((await v(root,pkg,login.result.token)).status,401);
  const replacementInstance=await harness({ADMIN_PASSWORD:settings.ADMIN_PASSWORD});
  assert.equal((await replacementInstance(root,pkg,red.result.token)).status,401);
  const green=await v('/api/admin/login',{login:'admin',password:settings.ADMIN_PASSWORD});
  assert.notEqual(red.result.token,green.result.token);

});

test('bank revision leaves real selector results separated by exam type, grade and assessment ID',async()=>{
  const {readFileSync}=require('node:fs'),{runInNewContext}=require('node:vm');
  // sameQuestionGroup is a single-line pure predicate in both versions.
  // Extract it without running app startup or using student accounts.
  const actual=filename=>{
    const line=readFileSync(require('node:path').join(__dirname,filename),'utf8').split('\n').find(l=>l.startsWith('function sameQuestionGroup('));
    assert.ok(line);
    return runInNewContext(`(${line})`,Object.create(null));
  };
  const current=actual('original/server.js'),proposed=actual('server.js');
  const olymp8={...example,id:'olymp-8',exam_type:'olympiad',grade:8};
  const olymp9={...olymp8,id:'olymp-9',grade:9};
  const assessment={...example,id:'bzhb-8',exam_type:'bzhb',grade:8,assessment_id:'assessment-a'};
  const separate={...assessment,id:'bzhb-8-other',assessment_id:'assessment-b'};
  const wrongType={...assessment,id:'tzhb-8',exam_type:'tzhb'};
  const setup=[example,stable,olymp8,olymp9,assessment,separate,wrongType];
  const ranges=[
    [{grade:11,subject:Subject},'unt',null,[example.id,stable.id]],
    [{grade:8,subject:Subject},'olympiad',null,[olymp8.id]],
    [{grade:9,subject:Subject},'olympiad',null,[olymp9.id]],
    [{grade:8,subject:Subject,assessment_id:assessment.assessment_id},'bzhb',{grade:8,subject:Subject},[assessment.id]]
  ];
  const select=(rows,f,s,t,w)=>rows.filter(q=>f(q,s,t,w));
  const fixture=Fixture({questions:setup});
  const revision=await commit(fixture);
  for(const [s,t,w,ids] of ranges){
    const before=select(setup,current,s,t,w);
    const after=select(fixture.questions,proposed,s,t,w);
    assert.deepEqual(before.map(q=>q.id),ids);
    assert.deepEqual(after.map(q=>q.id),ids);
    if(t!=='unt') assert.deepEqual(after,before);
  }
  assert.equal(fixture.questions[0].text,after.text);
  await rollback(fixture,revision.id);
  assert.deepEqual(fixture.questions,setup);
});

test('rollback preserves an active and a graded attempt started after the revision',async()=>{
  const f=Fixture(), before=f.questions[0], r=await commit(f);
  const staged=f.questions[0];
  const snapshot={...happy.question_snapshot[0],text:staged.text,options:staged.options,correct:staged.correct};
  const common={question_ids:[staged.id],question_snapshot:[snapshot]};
  f.recordAttempt({...common,id:'new-active',submitted_at:null,score:null});
  f.recordAttempt({...common,id:'new-graded',submitted_at:'synthetic',answers:{[staged.id]:staged.correct},score:staged.points});
  const afterApply=copy(f.attempts);
  await rollback(f,r.id);
  assert.deepEqual(f.questions[0],before);
  assert.notEqual(f.questions[0].correct,afterApply[2].question_snapshot[0].correct);
  assert.deepEqual(f.attempts,afterApply);
  assert(!f.calls.some(s=>/^(UPDATE|DELETE|INSERT).*attempts/.test(s)));
});
