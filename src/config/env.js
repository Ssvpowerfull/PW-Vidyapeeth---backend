import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.MONGODB_URL || '';

function resolveAiConfig() {
  const requested = (process.env.AI_PROVIDER || 'auto').toLowerCase();
  const anthropicKey = process.env.ANTHROPIC_API_KEY || '';
  const genericKey = process.env.AI_API_KEY || '';
  const openaiKey = process.env.OPENAI_API_KEY || genericKey;
  let provider = requested;
  let apiKey = genericKey;
  if (requested === 'auto') {
    if (anthropicKey) {
      provider = 'anthropic';
      apiKey = anthropicKey;
    } else {
      provider = openaiKey ? 'openai' : 'stub';
      apiKey = openaiKey;
    }
  } else if (requested === 'anthropic') {
    apiKey = anthropicKey || genericKey;
  } else if (requested === 'openai') {
    apiKey = openaiKey;
  } else if (requested === 'groq') {
    // Never send legacy provider credentials to Groq.
    apiKey = (process.env.GROQ_API_KEY || '').trim();
  }
  const analysisModel =
    provider === 'groq'
      ? (process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim()
      : process.env.AI_ANALYSIS_MODEL || (provider === 'anthropic' ? 'claude-sonnet-5' : 'gpt-4o-mini');
  const baseUrl =
    provider === 'anthropic'
      ? (process.env.ANTHROPIC_API_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '')
      : provider === 'groq' ? 'https://api.groq.com/openai/v1'
      : (process.env.AI_API_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  return {
    provider,
    apiKey,
    baseUrl,
    transcribeModel: process.env.AI_TRANSCRIBE_MODEL || 'whisper-1',
    analysisModel,
  };
}

const ai = resolveAiConfig();
const transcriptionProvider = (process.env.TRANSCRIPTION_PROVIDER || (ai.provider === 'groq' ? 'elevenlabs' : 'auto')).toLowerCase();
function boundedInteger(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 4000),
  mongoUri,
  jwtSecret: process.env.JWT_SECRET || '',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  allowPublicRegistration: process.env.ALLOW_PUBLIC_REGISTRATION === 'true',
  clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
  uploadDir: path.resolve(__dirname, '../../', process.env.UPLOAD_DIR || 'uploads'),
  ai,
  transcriptionProvider,
  elevenlabs: {
    apiKey: (process.env.ELEVENLABS_API_KEY || '').trim(),
    model: process.env.ELEVENLABS_MODEL || 'scribe_v3',
  },
  pilot: {
    enabled: process.env.PILOT_ENABLED === undefined ? ai.provider === 'groq' : process.env.PILOT_ENABLED === 'true',
    id: process.env.PILOT_ID || 'voice-uat-v1',
    days: boundedInteger('PILOT_DAYS', 30, 1, 365),
    audioSeconds: boundedInteger('PILOT_AUDIO_MINUTES', 300, 0, 100000) * 60,
    analyses: boundedInteger('PILOT_ANALYSIS_REQUESTS', 100, 0, 100000),
    maxRecordingSeconds: boundedInteger('PILOT_MAX_RECORDING_SECONDS', 600, 1, 1800),
    maxInputBytes: boundedInteger('PILOT_MAX_INPUT_BYTES', 65536, 4096, 240000),
    maxOutputTokens: boundedInteger('PILOT_MAX_OUTPUT_TOKENS', 8000, 512, 16000),
  },
  deepgram: {
    apiKey: process.env.DEEPGRAM_API_KEY || '',
    model: process.env.DEEPGRAM_MODEL || 'nova-3',
  },
  seed: {
    counsellorEmail: process.env.SEED_COUNSELLOR_EMAIL || 'counsellor@physicswallah.local',
    counsellorPassword: process.env.SEED_COUNSELLOR_PASSWORD || 'PhysicsWallah#2026',
    adminEmail: process.env.SEED_ADMIN_EMAIL || 'admin@physicswallah.local',
    adminPassword: process.env.SEED_ADMIN_PASSWORD || 'PhysicsWallah#2026',
  },
};

export function assertRuntimeConfig() {
  const missing = [];
  if (!env.mongoUri) missing.push('MONGODB_URI (or MONGO_URI / MONGODB_URL)');
  if (!env.jwtSecret || env.jwtSecret.length < 16) missing.push('JWT_SECRET (16+ characters)');
  if (!['auto','elevenlabs','deepgram','provider'].includes(env.transcriptionProvider)) missing.push('TRANSCRIPTION_PROVIDER (auto, elevenlabs, deepgram or provider)');
  if (env.pilot.enabled && (env.transcriptionProvider !== 'elevenlabs' || env.ai.provider !== 'groq')) {
    missing.push('Pilot requires TRANSCRIPTION_PROVIDER=elevenlabs and AI_PROVIDER=groq');
  }
  if (env.ai.provider === 'groq' && !env.pilot.enabled) missing.push('Groq pilot requires PILOT_ENABLED=true');
  if (env.pilot.enabled && env.elevenlabs.model !== 'scribe_v3') missing.push('Pilot requires ELEVENLABS_MODEL=scribe_v3');
  if (env.pilot.enabled && env.ai.analysisModel !== 'openai/gpt-oss-120b') missing.push('Pilot requires GROQ_MODEL=openai/gpt-oss-120b');
  if (missing.length) {
    throw new Error(
      `Missing environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`,
    );
  }
}

export function aiConfigured() {
  if (env.ai.provider === 'groq') {
    return env.pilot.enabled && env.transcriptionProvider === 'elevenlabs' &&
      env.ai.analysisModel === 'openai/gpt-oss-120b' && env.elevenlabs.model === 'scribe_v3' &&
      Boolean(env.ai.apiKey && env.elevenlabs.apiKey);
  }
  return Boolean(env.ai.apiKey) && ['openai','anthropic','http'].includes(env.ai.provider) &&
    (env.transcriptionProvider !== 'elevenlabs' || Boolean(env.elevenlabs.apiKey));
}

