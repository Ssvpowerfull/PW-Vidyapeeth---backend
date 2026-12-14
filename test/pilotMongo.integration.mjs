import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import { reservePilotQuota, pilotUsageStatus, PilotUsage, LIMIT_MESSAGE } from '../src/services/ai/pilotQuota.js';

const uri = process.env.TEST_MONGO_URI;
test('isolated MongoDB shared pilot quota: concurrency, duration, expiry, and no reset', {skip:!uri}, async()=>{
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//.test(uri)) throw Error('Only local test MongoDB allowed');
  await mongoose.connect(uri,{dbName:'pilot_qa_'+Date.now(),serverSelectionTimeoutMS:5000});
  const prior = {...env.pilot};
  try {
    Object.assign(env.pilot,{enabled:true,id:'qa',days:30,audioSeconds:120,analyses:3});
    assert.equal((await pilotUsageStatus()).startedAt,null);
    const requests = await Promise.allSettled(Array.from({length:20},()=>reservePilotQuota({audioSeconds:60,analyses:1})));
    assert.equal(requests.filter(x=>x.status==='fulfilled').length,2);
    assert.ok(requests.filter(x=>x.status==='rejected').every(x=>x.reason.statusCode===429 && x.reason.message===LIMIT_MESSAGE));
    const usage=await pilotUsageStatus();
    assert.equal(usage.audioSeconds,120); assert.equal(usage.analyses,2);
    await reservePilotQuota({audioSeconds:0,analyses:1});
    await assert.rejects(reservePilotQuota({audioSeconds:0,analyses:1}),{statusCode:429});
    const before=await PilotUsage.findById('qa').lean();
    await assert.rejects(reservePilotQuota({audioSeconds:0,analyses:0},new Date(before.expiresAt.getTime()+1000)),{statusCode:429});
    assert.equal((await PilotUsage.findById('qa').lean()).analyses,3);
  } finally {
    Object.assign(env.pilot,prior);
    await mongoose.connection.dropDatabase(); await mongoose.disconnect();
  }
});
