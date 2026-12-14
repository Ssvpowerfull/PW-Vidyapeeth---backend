import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { assertInsideUpload } from '../../middleware/upload.js';
import { mapDetectedLanguage } from './normalize.js';
import { providerFailure } from './providerErrors.js';
const run = promisify(execFile);
const SAMPLE_BYTES_PER_SECOND = 32000;

// Decode to a bounded, known-duration PCM payload. Do not trust browser-supplied
// duration or container metadata. Parse only supported media formats and never
// permit network protocols. The capped bytes are what the provider receives.
export async function prepareAudio(filePath, maxSeconds = env.pilot.maxRecordingSeconds) {
  const file = assertInsideUpload(filePath);
  let pcm;
  try {
    const { stdout } = await run('ffmpeg', ['-nostdin','-hide_banner','-loglevel','error',
      '-protocol_whitelist','file,pipe','-format_whitelist','matroska,webm,wav,mp3,mov,mp4,m4a,3gp,3g2,mj2,ogg,aac,flac',
      '-i',file,'-map','0:a:0','-vn','-sn','-dn','-t',String(maxSeconds + 1),
      '-ac','1','-ar','16000','-c:a','pcm_s16le','-f','s16le','pipe:1'],
      { encoding: 'buffer', timeout: 90000, maxBuffer: (maxSeconds + 1) * SAMPLE_BYTES_PER_SECOND + 65536, windowsHide: true });
    pcm = stdout;
  } catch (err) {
    if (err.code === 'ENOENT') throw new AppError('Audio processor is unavailable. Contact your administrator.', 503);
    throw new AppError('The recording could not be decoded. Upload a valid audio file and try again.', 422);
  }
  if (!pcm.length) throw new AppError('The recording contains no audio', 422);
  const seconds = Math.ceil(pcm.length / SAMPLE_BYTES_PER_SECOND);
  if (seconds > maxSeconds) throw new AppError(`Pilot recordings must be at most ${Math.floor(maxSeconds / 60)} minutes (${maxSeconds} seconds). Your recording is preserved.`, 422);
  return { pcm, seconds };
}

export function normalizeScribe(payload, language = 'mixed') {
  const text = String(payload?.text || '').trim();
  if (!text) throw new AppError('ElevenLabs did not detect speech in the recording', 422);
  const code = String(payload.language_code || '');
  const detected = mapDetectedLanguage(({ tel: 'te', eng: 'en' })[code] || code, language);
  const storedLanguage = language === 'mixed' ? 'mixed' : detected;
  const segments = [];
  let turn;
  for (const word of Array.isArray(payload.words) ? payload.words : []) {
    if (word.type === 'audio_event') continue;
    if (word.type === 'spacing') {
      if (turn) turn.text += String(word.text || '');
      continue;
    }
    if (word.type && word.type !== 'word') continue;
    const speakerId = typeof word.speaker_id === 'string' && /^speaker_\d+$/.test(word.speaker_id) ? word.speaker_id : 'unknown';
    const start = Math.max(0, Math.round(Number(word.start || 0) * 1000));
    const end = Math.max(start, Math.round(Number(word.end || 0) * 1000));
    if (!turn || turn.speakerId !== speakerId) {
      turn = { speaker: speakerId, speakerId, startMs: start, endMs: end, text: '', language: storedLanguage };
      segments.push(turn);
    }
    turn.text += String(word.text || '');
    turn.endMs = Math.max(turn.endMs, end);
  }
  return { text, language: storedLanguage, detectedLanguage: detected,
    segments: segments.map(t => ({...t, text:t.text.trim()})).filter(t => t.text),
    provider: 'elevenlabs', model: env.elevenlabs.model, isPlaceholder: false, placeholderMessage: '' };
}

// ElevenLabs rejects headerless PCM (`pcm_s16le_16` + a .pcm part) with HTTP 400
// even when the key and model are valid. A normal WAV container is accepted.
export function wavFromPcm(pcm) {
  const samples = Buffer.from(pcm);
  if (!samples.length || samples.length % 2 !== 0) {
    throw new AppError('The recording could not be decoded. Upload a valid audio file and try again.', 422);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

// Node's FormData/Blob upload is rejected by ElevenLabs (400) and Groq (403)
// even when the same file and key succeed from a normal multipart client.
export function multipartAudio(fields, file) {
  const boundary = '----PwBoundary' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  parts.push(Buffer.from(file.bytes));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function safeProblem(payload) {
  const detail = payload?.detail && typeof payload.detail === 'object' && !Array.isArray(payload.detail) ? payload.detail : payload?.error;
  if (!detail || typeof detail !== 'object') return '';
  return String(detail.code || detail.status || detail.type || '').slice(0, 80);
}

async function postAudio(url, headers, fields, file, name) {
  const payload = multipartAudio(fields, file);
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': payload.contentType },
    body: payload.body,
    signal: AbortSignal.timeout(180000),
  });
  if (response.ok) return response.json();
  const problem = await response.json().catch(() => null);
  const code = safeProblem(problem);
  const exhausted = ['quota_exceeded', 'insufficient_credits', 'rate_limit_exceeded'].includes(code) || response.status === 402 || response.status === 429;
  const error = providerFailure(name, exhausted ? 429 : response.status);
  error.providerCode = code;
  throw error;
}

async function requestScribe(bytes, name, type, model, language) {
  const fields = {
    file_format: 'other',
    model_id: model,
    diarize: 'true',
    timestamps_granularity: 'word',
    tag_audio_events: 'false',
  };
  if (language === 'te' || language === 'en') fields.language_code = language === 'te' ? 'tel' : 'eng';
  const payload = await postAudio(
    'https://api.elevenlabs.io/v1/speech-to-text',
    { 'xi-api-key': env.elevenlabs.apiKey },
    fields,
    { name, type, bytes },
    'ElevenLabs',
  );
  const result = normalizeScribe(payload, language);
  result.model = model;
  return result;
}

async function transcribeWithGroq(file, language) {
  const fields = { model: 'whisper-large-v3-turbo', response_format: 'verbose_json' };
  if (language === 'te' || language === 'en') fields.language = language;
  const payload = await postAudio(
    `${env.ai.baseUrl}/audio/transcriptions`,
    { Authorization: `Bearer ${env.ai.apiKey}` },
    fields,
    file,
    'Groq',
  );
  const text = String(payload.text || '').trim();
  if (!text) throw new AppError('Groq did not detect speech in the recording', 422);
  const segments = (Array.isArray(payload.segments) ? payload.segments : []).map((item) => ({
    speaker: 'unknown',
    startMs: Math.max(0, Math.round(Number(item.start || 0) * 1000)),
    endMs: Math.max(0, Math.round(Number(item.end || 0) * 1000)),
    text: String(item.text || '').trim(),
    language: language === 'te' || language === 'en' ? language : 'mixed',
  })).filter((item) => item.text);
  return {
    text,
    language: language === 'te' || language === 'en' ? language : 'mixed',
    detectedLanguage: String(payload.language || ''),
    segments,
    provider: 'groq',
    model: 'whisper-large-v3-turbo',
    isPlaceholder: false,
    placeholderMessage: '',
  };
}

export async function transcribeWithElevenLabs({ pcm, language = 'mixed', source, allowFallback = true }) {
  if (!env.elevenlabs.apiKey) throw new AppError('ElevenLabs API key is not configured. Contact your administrator.', 503);
  const files = [];
  if (source?.bytes?.length) files.push(source);
  if (pcm) files.push({ name: 'counselling.wav', type: 'audio/wav', bytes: wavFromPcm(pcm) });
  if (!files.length) throw new AppError('Recording file is missing', 400);
  let lastError;
  for (const file of files) {
    try {
      return await requestScribe(file.bytes, file.name, file.type, env.elevenlabs.model, language);
    } catch (error) {
      lastError = error;
      if (error.statusCode === 429) throw error;
      if (error.providerCode === 'unsupported_model' && env.elevenlabs.model !== 'scribe_v2') {
        try {
          return await requestScribe(file.bytes, file.name, file.type, 'scribe_v2', language);
        } catch (retryError) {
          lastError = retryError;
          if (retryError.statusCode === 429) throw retryError;
        }
      }
    }
  }
  if (allowFallback && env.ai.provider === 'groq' && env.ai.apiKey && lastError?.statusCode !== 429) {
    try {
      return await transcribeWithGroq(files[0], language);
    } catch (groqError) {
      throw new AppError(
        `Transcription failed. ElevenLabs ${lastError?.providerCode || lastError?.statusCode}; Groq ${groqError.providerCode || groqError.statusCode}. Your recording is preserved.`,
        502,
      );
    }
  }
  throw lastError;
}
