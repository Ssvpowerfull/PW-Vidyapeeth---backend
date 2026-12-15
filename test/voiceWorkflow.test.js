import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionSchema } from '../src/validators/schemas.js';
import { confirmVoiceRegistration } from '../src/services/voiceRegistrationService.js';
import { StubAiProvider } from '../src/services/ai/stubProvider.js';
import { extractRegistration } from '../src/services/ai/registration.js';
const validate = body => createSessionSchema.safeParse({body,params:{},query:{}}).success;
test('voice session requires no pre-registered identities',()=>assert.equal(validate({voiceRegistration:true,recordingConsent:true}),true));
test('voice session rejects missing consent',()=>assert.equal(validate({voiceRegistration:true}),false));
test('voice session rejects preselected student',()=>assert.equal(validate({voiceRegistration:true,recordingConsent:true,studentId:'aaaaaaaaaaaaaaaaaaaaaaaa'}),false));
test('manual workflow still accepts names',()=>assert.equal(validate({studentName:'Sai Kumar',parentName:'Ramesh Kumar'}),true));
test('manual workflow rejects missing names',()=>assert.equal(validate({}),false));
test('admin cannot confirm voice registration',async()=>assert.rejects(confirmVoiceRegistration({user:{role:'admin'}},'x',{}),{statusCode:403}));
test('invalid phone rejected before database write',async()=>assert.rejects(confirmVoiceRegistration({user:{role:'counsellor'},counsellor:{_id:'x'}},'x',{phone:'123'}),{statusCode:400}));
test('stub cannot produce actual transcription',async()=>{const r=await new StubAiProvider().transcribe({language:'te'});assert.equal(r.isPlaceholder,true);assert.equal(r.text,'');});
test('stub analysis stays placeholder',async()=>{const r=await new StubAiProvider().analyze({language:'en'});assert.equal(r.isPlaceholder,true);});
test('unsupported relation rejected',()=>assert.deepEqual(extractRegistration({relation:{value:'uncle',evidence:'I am his uncle'}},'I am his uncle'),{}));
test('unquoted number rejected',()=>assert.deepEqual(extractRegistration({phone:{value:'9876543210',evidence:'Hello'}},'Hello'),{}));
test('hallucinated name with unrelated real evidence must be rejected',()=>assert.deepEqual(extractRegistration({studentName:{value:'Invented Name',evidence:'Hello'}},'Hello'),{}));

test('15 guideline alignment preserves required points and fills missing entries', async()=>{
  const {alignCoverage}=await import('../src/jobs/processSession.js');
  const points=Array.from({length:15},(_,i)=>'Guideline '+String(i+1).padStart(2,'0'));
  const covered=points.slice(0,9).map(point=>({point,evidence:'Example evidence'}));
  const result=alignCoverage({coveredPoints:covered,missedPoints:[],summary:'Existing summary'},points);
  assert.deepEqual(result.requiredPoints,points);
  assert.equal(result.coveredPoints.length,9);
  assert.equal(result.missedPoints.length,6);
  assert.equal(result.summary,'Existing summary');
  assert.match(result.businessLoss,/15 points.*9 were covered and 6 were missed/);
});
test('Telugu names must occur in their evidence',()=>{
  assert.deepEqual(extractRegistration({studentName:{value:'సాయి',evidence:'నా పేరు రమేష్'}},'నా పేరు రమేష్'),{});
});
test('a student named in the call fills the field, and the counsellor introduction does not',()=>{
  const transcript='హలో ప్రీతి వాళ్ళ parents ఏ సర్ మాట్లాడుతుంది నా పేరు మునిప్రసాద్ నేను PhysicsWallah నుంచి కాల్ చేస్తున్నాను పాప 10th చదువుతుంది పాప MPC తీసుకుందాం BiPC NEET';
  const data=extractRegistration(null,transcript);
  assert.equal(data.studentName.value,'ప్రీతి');
  assert.equal(data.grade.value,'10th');
  assert.equal(data.targetProgram.value,'MPC, BiPC, NEET');
  assert.equal(data.parentName,undefined);
  assert.equal(JSON.stringify(data).includes('మునిప్రసాద్'),false);
});
test('Telugu and English family words fill the same fields',()=>{
  const telugu=extractRegistration(null,'హలో రవి వాళ్ళ పేరెంట్ మాట్లాడుతున్నారా నా పేరు లక్ష్మి నేను అతని నాన్న ఆమె 10వ తరగతి ఎంపీసీ నీట్ నా నంబర్ 9876543210 భాష తెలుగు');
  assert.equal(telugu.studentName.value,'రవి');
  assert.equal(telugu.parentName.value,'లక్ష్మి');
  assert.equal(telugu.grade.value,'10th');
  assert.equal(telugu.relation.value,'father');
  assert.equal(telugu.targetProgram.value,'MPC, NEET');
  assert.equal(telugu.phone.value,'9876543210');
  assert.equal(telugu.preferredLanguage.value,'te');
  const english=extractRegistration(null,"मेरा नाम Shweta. My name is Shilpa Agarwal and my son name is Pratham Agarwal. Talking with Ravi's parent. I am his mother. Class 10 NEET. My mobile number is 9876543210. Language is English.");
  assert.equal(english.studentName.value,'Pratham Agarwal');
  assert.equal(english.parentName.value,'Shilpa Agarwal');
  assert.equal(english.relation.value,'mother');
  assert.equal(english.grade.value,'10');
  assert.equal(english.preferredLanguage.value,'en');
  assert.notEqual(english.parentName.value,'Shweta');
  assert.notEqual(english.studentName.value,'Shweta');
  const hostel=extractRegistration(null,'హాస్టల్ వాళ్ళు ఫీ కట్టియటము కాలేజీ వాళ్ళు వేరంటే');
  assert.equal(hostel.studentName,undefined);
  assert.equal(hostel.parentName,undefined);
  assert.equal(extractRegistration({studentName:{value:'మునిప్రసాద్',evidence:'నా పేరు మునిప్రసాద్'}},'నా పేరు మునిప్రసాద్ నేను PhysicsWallah').studentName,undefined);
});

test('automatic registration requires complete extracted identity and valid phone',async()=>{
  const {automaticRegistrationBody}=await import('../src/services/ai/registration.js');
  const data=Object.fromEntries(Object.entries({studentName:'Sai Kumar',parentName:'Ramesh Kumar',grade:'10',relation:'father',phone:'9876543210'}).map(([key,value])=>[key,{value,evidence:value}]));
  assert.equal(automaticRegistrationBody(data).phone,'+919876543210');
  assert.equal(automaticRegistrationBody({...data,phone:null}),null);
  assert.equal(automaticRegistrationBody({...data,parentName:null}),null);
});
