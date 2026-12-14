import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { env } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';
import { User, Counsellor, CounsellingSession, AudioFile, Transcript, AiAnalysis, CoveragePoint, Student, Parent, Admission } from '../src/models/index.js';
import { LIMIT_MESSAGE } from '../src/services/ai/pilotQuota.js';

const uri = process.env.TEST_MONGO_URI;
const wave = () => {
  const data = Buffer.alloc(32000 + 44);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ',8);
  data.writeUInt32LE(16,16); data.writeUInt16LE(1,20); data.writeUInt16LE(1,22);
  data.writeUInt32LE(16000,24); data.writeUInt32LE(32000,28);
  data.writeUInt16LE(2,32); data.writeUInt16LE(16,34); data.write('data',36);
  data.writeUInt32LE(data.length - 44,40);
  return data;
};

test('real isolated MongoDB + HTTP: ElevenLabs/Groq mock pipeline, admin quota, reuse, rate-limit retry', {skip:!uri,timeout:35000}, async()=>{
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//.test(uri)) throw Error('Only local test MongoDB allowed');
  await mongoose.connect(uri,{dbName:'groq_qa_'+Date.now(),serverSelectionTimeoutMS:8000});
  const prior = { ai:env.ai, elevenlabs:env.elevenlabs, transcriptionProvider:env.transcriptionProvider, pilot:env.pilot, uploadDir:env.uploadDir, jwtSecret:env.jwtSecret };
  const realFetch = global.fetch;
  env.ai={provider:'groq',apiKey:'groq-test-only',analysisModel:'openai/gpt-oss-120b'};
  env.elevenlabs={apiKey:'eleven-test-only',model:'scribe_v3'};
  env.transcriptionProvider='elevenlabs';
  env.pilot={...env.pilot,enabled:true,id:'pipeline-test',audioSeconds:3,analyses:3,maxRecordingSeconds:5};
  env.uploadDir=path.join(env.uploadDir,'groq-qa-'+randomUUID());
  env.jwtSecret='synthetic-test-secret-not-production';
  const points = Array.from({length:15},(_,i)=>'Guideline '+(i+1));
  const transcript = 'My name is Ramesh Kumar. My son Sai Kumar is in Class 10. I am his father. We are interested in JEE. We explain scholarships.';
  const registration = {studentName:{value:'Sai Kumar',evidence:'My son Sai Kumar is in Class 10.'},parentName:{value:'Ramesh Kumar',evidence:'My name is Ramesh Kumar.'},grade:{value:'10',evidence:'Class 10'},relation:{value:'father',evidence:'I am his father.'},targetProgram:{value:'JEE',evidence:'We are interested in JEE.'}};
  let speechCalls=0, reportCalls=0, failReport=false, server;
  global.fetch = async (url,opts)=>{
    if (url==='https://api.elevenlabs.io/v1/speech-to-text') {
      speechCalls++; assert.equal(opts.headers['xi-api-key'],'eleven-test-only');
      assert.equal(opts.body.get('model_id'),'scribe_v3'); assert.equal(opts.body.get('file').size,32000);
      return Response.json({text:transcript,language_code:'eng',words:[{type:'word',text:transcript,start:0,end:1,speaker_id:'speaker_0'}]});
    }
    if(url==='https://api.groq.com/openai/v1/chat/completions') {
      reportCalls++; assert.equal(opts.headers.Authorization,'Bearer groq-test-only');
      const body=JSON.parse(opts.body);
      assert.equal(body.model,'openai/gpt-oss-120b');
      const context=JSON.parse(body.messages[1].content).context;
      assert.deepEqual(context.requiredPoints,points);
      assert.equal(context.voiceRegistration,true);
      if(failReport)return new Response('{}',{status:429});
      return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({
        summary:'QA report',registration,coveredPoints:[{point:points[0],evidence:'We explain scholarships.'}],missedPoints:[],
        speakerRoles:{speaker_0:'parent'},followUpActions:[{action:'Send course details',priority:'medium',suggestedOwner:'counsellor'}]
      })}}]});
    }
    throw Error('Unexpected outbound provider request');
  };
  try {
    await Promise.all([CounsellingSession.init(),AudioFile.init(),User.init(),Counsellor.init(),Student.init(),Parent.init(),Admission.init(),Transcript.init(),AiAnalysis.init()]);
    const counselorUser=await User.create({name:'QA',email:'counselor@qa.local',passwordHash:'test-hash',role:'counsellor'});
    const counselor=await Counsellor.create({user:counselorUser._id,employeeCode:'GROQ-QA'});
    const admin=await User.create({name:'QA admin',email:'admin@qa.local',passwordHash:'test-hash',role:'admin'});
    await CoveragePoint.insertMany(points.map((text,order)=>({text,order,active:true})));
    server=createApp().listen(0,'127.0.0.1');
    await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
    const base='http://127.0.0.1:'+server.address().port+'/api';
    const call=async(route,method='GET',body,as=counselorUser)=>{
      const headers=as?{Authorization:'Bearer '+signToken(as)}:{};
      if(body && !(body instanceof FormData)){headers['Content-Type']='application/json';body=JSON.stringify(body);}
      const r=await realFetch(base+route,{method,headers,body});
      return {status:r.status,body:await r.json()};
    };
    assert.equal((await call('/health','GET',undefined,null)).body.data.aiConfigured,true);
    assert.equal((await call('/pilot-usage')).status,403);
    assert.equal((await call('/pilot-usage','GET',undefined,null)).status,401);
    assert.equal((await call('/pilot-usage','GET',undefined,admin)).body.data.startedAt,null);
    const prepare=async()=>{
      const r=await call('/sessions','POST',{voiceRegistration:true,language:'en',title:'Phone counselling',directCall:{phone:'9123456789',contactRole:'parent'}});
      assert.equal(r.status,201,JSON.stringify(r.body)); return r.body.data.id;
    };
    const upload=async(id,consent=true)=>{
      const form=new FormData();form.append('audio',new Blob([wave()],{type:'audio/wav'}),'test.wav');
      form.append('durationSeconds','999');
      if(consent)form.append('recordingConsent','true');
      return call('/sessions/'+id+'/audio','POST',form);
    };
    const finish=async id=>{
      for(let i=0;i<160;i++){
        const data=(await call('/sessions/'+id)).body.data;
        if(['completed','failed'].includes(data.session.status)) return data;
        await new Promise(r=>setTimeout(r,50));
      }
      throw Error('Analysis timed out');
    };
    const first=await prepare();
    assert.equal((await upload(first,false)).status,400);
    assert.equal(speechCalls,0);
    assert.equal((await upload(first)).status,201);
    const a=await finish(first);
    assert.equal(a.session.status,'completed',a.session.processingError);
    assert.equal(a.session.registrationStatus,'confirmed');
    assert.equal(a.session.studentName,'Sai Kumar'); assert.equal(a.transcript.provider,'elevenlabs');
    assert.equal(a.analysis.provider,'groq');assert.equal(a.analysis.requiredPoints.length,15);
    assert.equal(a.analysis.coveredPoints.length,1);assert.equal(a.analysis.missedPoints.length,14);
    assert.equal(a.transcript.segments[0].speaker,'parent'); assert.equal(a.audio.durationSeconds,1);
    const admission=await Admission.create({student:a.session.student.id,studentName:'Sai Kumar',parentName:'Ramesh Kumar',counsellor:counselor._id,program:'JEE',stage:'offered'});
    const repeat=await prepare(); assert.equal((await upload(repeat)).status,201);
    const b=await finish(repeat);
    assert.equal(b.session.registrationStatus,'confirmed');
    assert.equal(b.session.student.id,a.session.student.id); assert.equal(b.session.admission.id,String(admission._id)); assert.equal(b.session.admission.stage,'offered');
    assert.equal(await Student.countDocuments(),1); assert.equal(await Parent.countDocuments(),1);
    const pending=await prepare();failReport=true;
    assert.equal((await upload(pending)).status,201);
    const failed=await finish(pending);
    assert.equal(failed.session.status,'failed');assert.match(failed.session.processingError,/Groq AI usage limit/);
    assert.equal(failed.transcript.provider,'elevenlabs');
    const stored=await AudioFile.findOne({session:pending});assert.equal((await fs.stat(stored.storagePath)).isFile(),true);
    assert.equal(speechCalls,3);assert.equal(reportCalls,3);
    env.pilot.analyses=4;failReport=false;
    assert.equal((await call('/sessions/'+pending+'/process','POST')).status,202);
    const retried=await finish(pending);
    assert.equal(retried.session.status,'completed',retried.session.processingError);assert.equal(speechCalls,3);assert.equal(reportCalls,4);
    const blocked=await prepare(); assert.equal((await upload(blocked)).status,201);
    const c=await finish(blocked);
    assert.equal(c.session.status,'failed');assert.equal(c.session.processingError,LIMIT_MESSAGE);
    assert.equal(speechCalls,3);assert.equal(reportCalls,4);
    assert.equal((await fs.stat((await AudioFile.findOne({session:blocked})).storagePath)).isFile(),true);
    const usage=(await call('/pilot-usage','GET',undefined,admin)).body.data;
    assert.equal(usage.audioSeconds,3);assert.equal(usage.analyses,4);assert.equal(usage.audioLimitReached,true);assert.equal(usage.analysisLimitReached,true);
  } finally {
    if(server)await new Promise(r=>server.close(r));
    global.fetch=realFetch; await fs.rm(env.uploadDir,{recursive:true,force:true});Object.assign(env,prior);
    await mongoose.connection.dropDatabase();await mongoose.disconnect();
  }
});
