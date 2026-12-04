'use strict';
// Optional synthetic PostgreSQL integration (no network or production DB):
// PGLITE_PATH=/absolute/path/to/pglite/dist/index.cjs node --test unt-revisions.pg.test.js
const test=require('node:test'),assert=require('node:assert/strict');
const modulePath=process.env.PGLITE_PATH;
const {schema,applyBatch,rollback,history}=require('./unt-revisions');
test('PostgreSQL integration: 5,565 immutable IDs, stable attempts, atomic apply/rollback and conflict checks',{skip:!modulePath},async()=>{
  const {PGlite}=require(modulePath),db=new PGlite();
  // PGlite provides a single-session, ephemeral PostgreSQL database. Adapter
  // matches the pg Pool contract while all statements run unchanged.
  const query=async(s,p)=>{
    const result=await db.query(s,p);
    return {...result,rowCount:result.affectedRows??result.rows.length};
  };
  const pool={query,connect:async()=>({query,release(){}})};
  try{
    await db.exec(`CREATE TABLE questions(id text PRIMARY KEY,grade int NOT NULL,subject text NOT NULL,text text NOT NULL,options jsonb NOT NULL,correct int NOT NULL,points int NOT NULL DEFAULT 1,draft boolean NOT NULL DEFAULT false,exam_type text NOT NULL DEFAULT 'olympiad',image_url text NOT NULL DEFAULT '',image_source text NOT NULL DEFAULT '',assessment_id text NOT NULL DEFAULT '');
      CREATE TABLE attempts(id text PRIMARY KEY,question_ids jsonb NOT NULL DEFAULT '[]'::jsonb,question_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,score int,submitted_at timestamptz);
      ${schema}`);
    const subject='Қазақстан тарихы',subjects=new Set([subject]),n=5565;
    const pack={schemaVersion:1,edits:[]},opts=['A нұсқа','B нұсқа','C нұсқа','D нұсқа'];
    const next=['A талдау','B талдау','C талдау','D талдау'];
    await query(`INSERT INTO questions(id,grade,subject,text,options,correct,points,draft,exam_type,image_url,image_source)
      SELECT 'u'||i,11,$1,'Сынақ жолы '||i,$2::jsonb,0,(i%2)+1,false,'unt','/uploads/synthetic.jpg','Сынақ' FROM generate_series(1,${n}) i`,[subject,JSON.stringify(opts)]);
    await query(`INSERT INTO questions(id,grade,subject,text,options,correct,points,draft,exam_type,assessment_id) VALUES
      ('grade10',10,$1,'Басқа сынып',$2::jsonb,0,1,false,'unt',''),
      ('olympiad',11,$1,'Өзге сынақ',$2::jsonb,0,1,false,'olympiad',''),
      ('draft',11,$1,'Нобай',$2::jsonb,0,1,true,'unt',''),
      ('assess',11,$1,'Сынып жұмысы',$2::jsonb,0,1,false,'unt','a')`,[subject,JSON.stringify(opts)]);
    const take=await query('SELECT * FROM questions ORDER BY id');
    const shot={id:'u1',text:'Сынақ жолы 1',options:opts,correct:0,points:2,grade:11,subject};
    await query(`INSERT INTO attempts VALUES ('archived','["u1"]',$1::jsonb,2,now()),('active','["u1"]',$1::jsonb,NULL,NULL)`,[JSON.stringify([shot])]);
    const shots0=await query('SELECT * FROM attempts ORDER BY id');
    for(let i=1;i<=n;i++)pack.edits.push({before:{subject,text:'Сынақ жолы '+i,options:opts,correct:0,points:(i%2)+1,imageUrl:'/uploads/synthetic.jpg',imageSource:'Сынақ'},after:{text:'Талдау жолы '+i,options:next,correct:2}});
    await query(`INSERT INTO attempts VALUES ('legacy','["u55"]','[]',NULL,NULL)`);
    await assert.rejects(applyBatch(pool,pack,subjects),{status:409});
    await query("DELETE FROM attempts WHERE id='legacy'");
    const p=await applyBatch(pool,pack,subjects);
    assert.equal(p.count,n);assert.deepEqual((await query('SELECT * FROM questions ORDER BY id')).rows,take.rows);
    const r=await applyBatch(pool,pack,subjects,p.stamp);
    assert.equal(r.count,n);assert.equal((await history(pool)).revisions[0].count,n);
    const changed=(await query('SELECT * FROM questions ORDER BY id')).rows;
    for(let j=0;j<changed.length;j++){
      const q0=take.rows[j],q1=changed[j];
      assert.deepEqual(q1,q0.id.startsWith('u')?{...q0,text:'Талдау жолы '+q0.id.slice(1),options:next,correct:2}:q0);
    }
    assert.deepEqual((await query('SELECT * FROM attempts ORDER BY id')).rows,shots0.rows);
    await assert.rejects(applyBatch(pool,pack,subjects,p.stamp),{status:409});
    const changedShot={...shot,text:'Талдау жолы 1',options:next,correct:2};
    await query(`INSERT INTO attempts VALUES
       ('between-active','["u1"]',$1::jsonb,NULL,NULL),
       ('between-graded','["u1"]',$1::jsonb,2,now())`,[JSON.stringify([changedShot])]);
    const acrossRollback=await query('SELECT * FROM attempts ORDER BY id');
    await rollback(pool,r.id);
    assert.deepEqual((await query('SELECT * FROM questions ORDER BY id')).rows,take.rows);
    assert.deepEqual((await query('SELECT * FROM attempts ORDER BY id')).rows,acrossRollback.rows);
  } finally {await db.close()}
});
