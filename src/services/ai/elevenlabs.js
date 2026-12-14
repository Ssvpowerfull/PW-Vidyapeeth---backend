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

export async function transcribeWithElevenLabs({ pcm, language = 'mixed' }) {
  if (!env.elevenlabs.apiKey) throw new AppError('ElevenLabs API key is not configured. Contact your administrator.', 503);
  const wav = wavFromPcm(pcm);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength)], { type: 'audio/wav' }), 'counselling.wav');
  form.append('file_format', 'other');
  form.append('model_id', env.elevenlabs.model);
  form.append('diarize', 'true');
  form.append('timestamps_granularity', 'word');
  form.append('tag_audio_events', 'false');
  if (language === 'te' || language === 'en') form.append('language_code', language === 'te' ? 'tel' : 'eng');
  // Mixed: let Scribe detect the language, preserving the original speech.
  const response = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
    method: 'POST', headers: { 'xi-api-key': env.elevenlabs.apiKey },
    body: form, signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) {
    // ElevenLabs can signal exhausted credits with HTTP 401 and a structured status.
    // Inspect only the status; never log the response body.
    const detail = await response.json().catch(() => null);
    const exhausted = ['quota_exceeded', 'insufficient_credits'].includes(detail?.detail?.status);
    throw providerFailure('ElevenLabs', exhausted ? 429 : response.status);
  }
  return normalizeScribe(await response.json(), language);
}
