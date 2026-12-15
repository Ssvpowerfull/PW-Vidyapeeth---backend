import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { env } from '../src/config/env.js';
import { prepareAudio, normalizeScribe, transcribeWithElevenLabs, wavFromPcm } from '../src/services/ai/elevenlabs.js';
import { makePilotAnalysisRequest, analyzePilot, alignPilotCoverage } from '../src/services/ai/pilotAnalysis.js';
import { providerFailure } from '../src/services/ai/providerErrors.js';

function wave(seconds) {
  const data = Buffer.alloc(seconds * 32000 + 44);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16000, 24); data.writeUInt32LE(32000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(data.length - 44, 40);
  return data;
}

test('decodes WAV to actual bounded PCM and rejects long or invalid audio', async () => {
  const old = env.uploadDir;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-audio-'));
  env.uploadDir = dir;
  try {
    const file = path.join(dir, 'test.wav');
    await fs.writeFile(file, wave(2));
    const { pcm, seconds } = await prepareAudio(file, 3);
    assert.equal(seconds, 2);
    assert.equal(pcm.length, 64000);
    await assert.rejects(prepareAudio(file, 1), {statusCode:422});
    await fs.writeFile(file, 'not audio');
    await assert.rejects(prepareAudio(file, 3), {statusCode:422});
    await assert.rejects(prepareAudio(path.join(dir,'..','outside.wav'),3), {statusCode:400});
  } finally { env.uploadDir = old; await fs.rm(dir,{recursive:true,force:true}); }
});

const scribe = {text:'నమస్తే Sai',language_code:'tel',words:[
  {type:'word',text:'నమస్తే',speaker_id:'speaker_0',start:0,end:0.5},
  {type:'spacing',text:' '},
  {type:'word',text:'Sai',speaker_id:'speaker_1',start:0.6,end:1},
]};
test('Scribe maintains Telugu text, speaker IDs, timings and mixed language', () => {
  const r = normalizeScribe(scribe, 'mixed');
  assert.equal(r.text,'నమస్తే Sai'); assert.equal(r.language,'mixed'); assert.equal(r.detectedLanguage,'te');
  assert.deepEqual(r.segments.map(x=>[x.speakerId,x.startMs,x.endMs,x.text]), [['speaker_0',0,500,'నమస్తే'],['speaker_1',600,1000,'Sai']]);
  assert.throws(()=>normalizeScribe({text:''}),{statusCode:422});
});
test('ElevenLabs request sends a WAV container, v3, diarization and optional language without legacy keys', async () => {
  const prior = {...env.elevenlabs}; const fetchOld = global.fetch;
  env.elevenlabs.apiKey='test-only'; env.elevenlabs.model='scribe_v3';
  assert.throws(() => wavFromPcm(Buffer.alloc(0)), { statusCode: 422 });
  assert.throws(() => wavFromPcm(Buffer.alloc(1)), { statusCode: 422 });
  try {
    global.fetch = async (url, opts) => {
      assert.equal(url,'https://api.elevenlabs.io/v1/speech-to-text');
      assert.equal(opts.headers['xi-api-key'],'test-only');
      assert.match(opts.headers['Content-Type'], /^multipart\/form-data; boundary=/);
      const body = Buffer.from(opts.body);
      assert.match(body.toString('utf8'), /name="model_id"\r\n\r\nscribe_v3/);
      assert.match(body.toString('utf8'), /name="file_format"\r\n\r\nother/);
      assert.match(body.toString('utf8'), /name="language_code"\r\n\r\ntel/);
      assert.equal(body.subarray(body.indexOf('RIFF'), body.indexOf('RIFF') + 4).toString(), 'RIFF');
      return Response.json(scribe);
    };
    assert.equal((await transcribeWithElevenLabs({pcm:Buffer.alloc(32000),language:'te'})).provider,'elevenlabs');
    global.fetch = async () => new Response('{}',{status:429});
    await assert.rejects(transcribeWithElevenLabs({pcm:Buffer.alloc(32000)}),{statusCode:429});
  } finally { Object.assign(env.elevenlabs,prior); global.fetch=fetchOld; }
});
test('Groq GPT-OSS request is bounded, single-call and retains original registration and 15 guidelines context', async () => {
  const prior = {...env.ai}; const fetchOld = global.fetch;
  env.ai.apiKey='test-only'; env.ai.provider='groq'; env.ai.analysisModel='openai/gpt-oss-120b';
  const points=Array.from({length:15},(_,i)=>'Point '+(i+1));
  const args={transcript:'My name is Sai. We have classes.',language:'mixed',context:{voiceRegistration:true,requiredPoints:points}};
  try {
    const req = makePilotAnalysisRequest(args);
    assert.equal(req.model,'openai/gpt-oss-120b'); assert.equal(req.reasoning_effort,'low'); assert.equal(req.include_reasoning,false); assert.equal('store' in req,false);
    assert.deepEqual(JSON.parse(req.messages[1].content).context.requiredPoints,points);
    assert.match(req.messages[0].content,/registration/i);
    assert.throws(()=>makePilotAnalysisRequest({...args,transcript:'x'.repeat(env.pilot.maxInputBytes)}),{statusCode:422});
    let calls=0;
    global.fetch = async(url, opts)=>{
      calls++; assert.equal(url,'https://api.groq.com/openai/v1/chat/completions');
      const body=JSON.parse(opts.body); assert.equal(body.model,'openai/gpt-oss-120b'); assert.equal(opts.headers.Authorization,'Bearer test-only'); assert.equal(body.max_completion_tokens,env.pilot.maxOutputTokens);
      return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({summary:'Demo',coveredPoints:[{point:'Point 1',evidence:'We have classes.'},{point:'Point 2',evidence:'Invented statement'}],missedPoints:[],speakerRoles:{speaker_0:'parent',speaker_1:'invalid'}})}}]});
    };
    const a = alignPilotCoverage(await analyzePilot(args),points,args.transcript);
    assert.equal(calls,1); assert.equal(a.provider,'groq'); assert.equal(a.coveredPoints.length,1); assert.equal(a.missedPoints.length,14); assert.deepEqual(a.requiredPoints,points);
    assert.deepEqual(a.speakerRoles,{speaker_0:'parent'});
    global.fetch = async()=>Response.json({choices:[{finish_reason:'length',message:{content:'{"summary":"Only a summary"}'}}]});
    const partial = await analyzePilot(args);
    assert.equal(partial.summary,'Only a summary');
    assert.deepEqual(partial.coveredPoints,[]);
    assert.deepEqual(partial.missedPoints,[]);
    global.fetch = async()=>new Response('sensitive provider body',{status:429});
    await assert.rejects(analyzePilot(args),error=>error.statusCode===429 && !error.message.includes('sensitive provider body'));
  } finally { Object.assign(env.ai,prior); global.fetch=fetchOld; }
});
test('Telugu or English speech covers an English point only when the quote was spoken',()=>{
  const points=['Explain the course fee structure and payment schedule.','Explain the 95% attendance requirement.'];
  const transcript='కోర్సు ఫీ యాభై వేలు అని చెప్పాను. హాస్టల్ ఉంది.';
  const covered=alignPilotCoverage({coveredPoints:[{point:points[0],evidence:'కోర్సు ఫీ, యాభై వేలు అని చెప్పాను'}],missedPoints:[]},points,transcript);
  assert.equal(covered.coveredPoints.length,1);
  assert.equal(covered.missedPoints[0].point,points[1]);
  const translated=alignPilotCoverage({coveredPoints:[{point:points[0],evidence:'The course fee is fifty thousand'}],missedPoints:[]},points,transcript);
  assert.equal(translated.coveredPoints.length,1);
  assert.match(translated.coveredPoints[0].evidence,/ఫీ/);
  assert.equal(translated.coveredPoints[0].evidence.includes('fifty thousand'),false);
  assert.equal(translated.missedPoints.length,1);
});
test('spoken Telugu or English covers the point even when the model says it was missed',()=>{
  const points=['Introduction to PW Vidyapeeth.','Explain the course fee structure and payment schedule.','Explain the 95% attendance requirement.'];
  const transcript='నేను PhysicsWallah కాలేజీ నుంచి కాల్ చేస్తున్నాను హాస్టల్ ఫీ మాత్రమే పే చేసుకుంటారు';
  const result=alignPilotCoverage({coveredPoints:[],missedPoints:points.map(point=>({point,lossReason:'Not discussed'}))},points,transcript);
  assert.equal(result.coveredPoints.length,2);
  assert.match(result.coveredPoints[0].evidence,/PhysicsWallah/);
  assert.match(result.coveredPoints[1].evidence,/ఫీ/);
  assert.equal(result.missedPoints.length,1);
  assert.match(result.missedPoints[0].point,/attendance/);
});
test('provider errors preserve recordings and distinguish quota versus credentials',()=>{
  assert.equal(providerFailure('Groq',429).statusCode,429);
  assert.equal(providerFailure('ElevenLabs',401).statusCode,502);
  assert.match(providerFailure('Groq',500).message,/recording is preserved/i);
});

test('quota rejects before provider access and admin status reflects reservation', async () => {
  const { PilotUsage, reservePilotQuota, pilotUsageStatus, LIMIT_MESSAGE } = await import('../src/services/ai/pilotQuota.js');
  const prior = {...env.pilot};
  const methods = {updateOne:PilotUsage.updateOne,findById:PilotUsage.findById,findOneAndUpdate:PilotUsage.findOneAndUpdate};
  const now = new Date('2026-12-14T00:00:00Z');
  let record;
  try {
    Object.assign(env.pilot,{enabled:true,id:'mock-pilot',days:30,audioSeconds:60,analyses:2});
    PilotUsage.findById=()=>({lean:async()=>record||null});
    PilotUsage.updateOne=async(filter,update)=>{assert.equal(filter._id,'mock-pilot');record ||= {_id:filter._id,...update.$setOnInsert};};
    PilotUsage.findOneAndUpdate=async(filter,update)=>{
      if(record.audioSeconds>filter.audioSeconds.$lte || record.analyses>filter.analyses.$lte || record.expiresAt<=filter.expiresAt.$gt)return null;
      record.audioSeconds+=update.$inc.audioSeconds; record.analyses+=update.$inc.analyses;
      return record;
    };
    assert.equal((await pilotUsageStatus(now)).startedAt,null);
    await reservePilotQuota({audioSeconds:60,analyses:1},now);
    await assert.rejects(reservePilotQuota({audioSeconds:1,analyses:1},now),{message:LIMIT_MESSAGE,statusCode:429});
    await reservePilotQuota({audioSeconds:0,analyses:1},now);
    assert.equal((await pilotUsageStatus(now)).analysisLimitReached,true);
    assert.equal((await pilotUsageStatus(now)).audioLimitReached,true);
    await assert.rejects(reservePilotQuota({audioSeconds:0,analyses:0},new Date('2027-01-15T00:00:00Z')),{statusCode:429});
  } finally { Object.assign(env.pilot,prior); Object.assign(PilotUsage,methods); }
});

test('Groq env honors only matching credentials and ignores old model/base settings; stub remains inert', async()=>{
  const { spawnSync } = await import('node:child_process');
  const check = (overrides) => {
    const childEnv = {...process.env};
    for (const name of Object.keys(childEnv)) if (/^(AI_|PILOT_|TRANSCRIPTION_PROVIDER|GROQ_|ELEVENLABS_|ANTHROPIC_|OPENAI_|DEEPGRAM_)/.test(name)) delete childEnv[name];
    Object.assign(childEnv,{MONGODB_URI:'mongodb://localhost:27017/test',JWT_SECRET:'test-only-not-production-secret',AI_PROVIDER:'groq',GROQ_API_KEY:'groq-test-key',ELEVENLABS_API_KEY:'eleven-test-key',GROQ_MODEL:'openai/gpt-oss-120b',AI_API_KEY:'legacy-key',AI_ANALYSIS_MODEL:'old-model',AI_API_BASE_URL:'https://example.invalid',...overrides});
    const r=spawnSync(process.execPath,['--input-type=module','-e',`import {env,aiConfigured,assertRuntimeConfig} from './src/config/env.js'; let valid=true; try { assertRuntimeConfig() } catch {valid=false}; console.log(JSON.stringify({provider:env.ai.provider,keyIsGroq:env.ai.apiKey==='groq-test-key',url:env.ai.baseUrl,model:env.ai.analysisModel,transcription:env.transcriptionProvider,pilot:env.pilot.enabled,configured:aiConfigured(),valid}))`],{env:childEnv,encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').at(-1));
  };
  const groq=check({});
  assert.deepEqual(groq,{provider:'groq',keyIsGroq:true,url:'https://api.groq.com/openai/v1',model:'openai/gpt-oss-120b',transcription:'elevenlabs',pilot:true,configured:true,valid:true});
  assert.equal(check({GROQ_API_KEY:''}).configured,false);
  assert.equal(check({ELEVENLABS_API_KEY:''}).configured,false);
  assert.equal(check({GROQ_MODEL:'wrong-model'}).valid,false);
  assert.equal(check({PILOT_ENABLED:'false'}).valid,false);
  assert.equal(check({TRANSCRIPTION_PROVIDER:'deepgram'}).valid,false);
  const stub=check({AI_PROVIDER:'stub'});
  assert.equal(stub.configured,false); assert.equal(stub.pilot,false); assert.equal(stub.valid,true);
});
