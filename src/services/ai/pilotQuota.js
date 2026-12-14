import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';

// One persisted counter for the whole pilot, not a per-user allowance.
// The unique _id and single atomic update keep concurrent requests within both limits.
const schema = new mongoose.Schema({
  _id: String,
  startedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  audioSeconds: { type: Number, default: 0, required: true },
  analyses: { type: Number, default: 0, required: true },
}, { collection: 'pilot_ai_usage', versionKey: false });
export const PilotUsage = mongoose.model('PilotUsage', schema);
export const LIMIT_MESSAGE = 'Pilot AI usage limit exceeded. Contact your administrator to continue AI analysis. Your recording and existing reports are preserved.';

async function getCounter(now) {
  const id = env.pilot.id;
  try {
    await PilotUsage.updateOne({ _id: id }, { $setOnInsert: {
      startedAt: now, expiresAt: new Date(now.getTime() + env.pilot.days * 86400000),
      audioSeconds: 0, analyses: 0,
    } }, { upsert: true });
  } catch (err) {
    if (err.code !== 11000) throw err;
  }
  return PilotUsage.findById(id).lean();
}

export async function reservePilotQuota({ audioSeconds = 0, analyses = 1 } = {}, now = new Date()) {
  if (!env.pilot.enabled) return;
  if (!Number.isSafeInteger(audioSeconds) || audioSeconds < 0 || !Number.isSafeInteger(analyses) || analyses < 0) {
    throw new AppError('Invalid AI usage reservation', 400);
  }
  await getCounter(now);
  const reserved = await PilotUsage.findOneAndUpdate({
    _id: env.pilot.id,
    expiresAt: { $gt: now },
    audioSeconds: { $lte: env.pilot.audioSeconds - audioSeconds },
    analyses: { $lte: env.pilot.analyses - analyses },
  }, { $inc: { audioSeconds, analyses } }, { new: true });
  if (!reserved) throw new AppError(LIMIT_MESSAGE, 429);
  // Reservations are deliberately not refunded on timeouts/errors: a provider may
  // have billed an attempted request. This trades unused credit for a safer cap.
  return reserved;
}

export async function pilotUsageStatus(now = new Date()) {
  const config = env.pilot;
  if (!config.enabled) return { enabled: false };
  // Viewing Settings must not start the pilot clock.
  const record = await PilotUsage.findById(config.id).lean();
  const audioSeconds = record?.audioSeconds || 0;
  const analyses = record?.analyses || 0;
  const expired = Boolean(record && record.expiresAt <= now);
  return {
    enabled: true,
    startedAt: record?.startedAt || null,
    expiresAt: record?.expiresAt || null,
    days: config.days,
    audioSeconds, audioLimitSeconds: config.audioSeconds,
    analyses, analysisLimit: config.analyses,
    maxRecordingSeconds: config.maxRecordingSeconds,
    expired,
    audioLimitReached: expired || audioSeconds >= config.audioSeconds,
    analysisLimitReached: expired || analyses >= config.analyses,
  };
}
