import fs from 'fs';
import { extractRegistration, automaticRegistrationBody } from '../services/ai/registration.js';
import { confirmVoiceRegistration } from '../services/voiceRegistrationService.js';
import { AppError } from '../utils/AppError.js';
import {
  AiAnalysis,
  AudioFile,
  CounsellingSession,
  CoveragePoint,
  FollowUp,
  Transcript,
} from '../models/index.js';
import { env, aiConfigured } from '../config/env.js';
import { prepareAudio, transcribeWithElevenLabs } from '../services/ai/elevenlabs.js';
import { reservePilotQuota } from '../services/ai/pilotQuota.js';
import { analyzePilot, alignPilotCoverage } from '../services/ai/pilotAnalysis.js';
import { transcribeWithDeepgram } from '../services/ai/deepgram.js';
import { createAiProvider } from '../services/ai/index.js';
import { loadReferenceScript } from '../controllers/referenceController.js';

/**
 * In-process background step. Replace enqueueSessionProcessing with a queue
 * worker later; runSessionProcessing is the unit of work either way.
 */
const running = new Set();

async function transcribeOriginalFirst(audio, language) {
  const source = {
    bytes: await fs.promises.readFile(audio.storagePath),
    name: audio.originalName || 'recording.mp3',
    type: audio.mimeType || 'application/octet-stream',
  };
  try {
    return await transcribeWithElevenLabs({ language, source, allowFallback: false });
  } catch (error) {
    if (error.statusCode === 429) throw error;
    const prepared = await prepareAudio(audio.storagePath);
    if (prepared.seconds) {
      audio.durationSeconds = prepared.seconds;
      await audio.save();
    }
    return transcribeWithElevenLabs({ pcm: prepared.pcm, language });
  }
}

export function enqueueSessionProcessing(sessionId) {
  const key = String(sessionId);
  if (running.has(key)) return;
  running.add(key);
  setImmediate(() => {
    runSessionProcessing(key)
      .catch((error) => {
        console.error('Session processing failed:', error.message);
      })
      .finally(() => running.delete(key));
  });
}

export async function runSessionProcessing(sessionId) {
  const session = await CounsellingSession.findById(sessionId);
  if (!session) return;
  try {
    const pasted = session.inputSource === 'text' ? await Transcript.findOne({ session: session._id, source: 'text' }) : null;
    const audio = pasted ? null : await AudioFile.findOne({ session: session._id });
    if (!pasted && !audio) throw new AppError('Paste a conversation or upload a recording before analysis', 400);
    if (audio && !fs.existsSync(audio.storagePath)) throw new AppError('Stored recording is missing', 400);

    const points = await CoveragePoint.find({ active: true }).sort({ order: 1, createdAt: 1 });
    const requiredPoints = points.map((point) => point.text);
    const referenceScript = await loadReferenceScript();

    const pilot = env.pilot.enabled;
    const useElevenLabs = env.transcriptionProvider === 'elevenlabs';
    if (pilot && !aiConfigured()) {
      throw new AppError('Pilot AI API keys are not configured. Contact your administrator. Your recording is preserved.', 503);
    }
    const provider = pilot ? null : createAiProvider();
    let transcript = pasted;
    // Reprocessing a saved ElevenLabs transcript should not re-charge transcription.
    if (useElevenLabs && audio) transcript = await Transcript.findOne({
      session: session._id, audioFile: audio._id, provider: 'elevenlabs', isPlaceholder: false, text: { $ne: '' },
    });
    if (pilot) await reservePilotQuota({ audioSeconds: transcript ? 0 : (audio?.durationSeconds || 0), analyses: 1 });
    if (!transcript) {
      const transcriptResult = useElevenLabs
        ? await transcribeOriginalFirst(audio, session.language)
        : (env.transcriptionProvider === 'deepgram' || (env.transcriptionProvider === 'auto' && env.deepgram.apiKey))
        ? await transcribeWithDeepgram({
            filePath: audio.storagePath,
            mimeType: audio.mimeType,
            language: session.language,
          })
        : await provider.transcribe({
            filePath: audio.storagePath,
            filename: audio.originalName,
            mimeType: audio.mimeType,
            language: session.language,
          });
      transcript = await Transcript.findOneAndUpdate(
        { session: session._id },
        {
          session: session._id,
          audioFile: audio._id,
          source: 'audio',
          language: transcriptResult.language,
          detectedLanguage: transcriptResult.detectedLanguage || '',
          text: transcriptResult.text,
          segments: transcriptResult.segments,
          provider: transcriptResult.provider,
          model: transcriptResult.model || '',
          isPlaceholder: Boolean(transcriptResult.isPlaceholder),
          placeholderMessage: transcriptResult.placeholderMessage || '',
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
    }

    const speakerContext = {
      studentName: session.studentName,
      parentName: session.parentName,
    };
    const timedTurns = Array.isArray(transcript.segments) ? transcript.segments.map((item) => ({ ...item.toObject?.() ?? item })) : [];
    const speakers = !pilot && typeof provider.identifySpeakers === 'function'
      ? await provider.identifySpeakers({ transcript: transcript.text, context: speakerContext })
      : [];
    if (speakers.length) {
      const keepTiming = timedTurns.length === speakers.length;
      transcript.segments = speakers.map((turn, index) => ({
        speaker: turn.speaker,
        startMs: keepTiming ? Number(timedTurns[index].startMs || 0) : 0,
        endMs: keepTiming ? Number(timedTurns[index].endMs || 0) : 0,
        text: turn.text,
        language: transcript.language || session.language || 'mixed',
      }));
      await transcript.save();
    }
    const labelled = speakers.length
      ? speakers.map((turn) => `${turn.speaker}: ${turn.text}`).join('\n\n')
      : transcript.text;

    const analysisContext = {
      ...speakerContext,
      ...(session.voiceRegistration ? { voiceRegistration: true } : {}),
      sessionLanguage: session.language,
      requiredPoints,
      ...(referenceScript ? { referenceScript } : {}),
    };
    let analysisResult;
    if (pilot) {
      const turns = timedTurns.map(turn => ({ speakerId: turn.speakerId || turn.speaker, text: turn.text, startMs: turn.startMs, endMs: turn.endMs }));
      analysisResult = alignPilotCoverage(await analyzePilot({
        transcript: transcript.text, language: session.language, context: analysisContext, turns,
      }), requiredPoints, transcript.text);
      if (turns.length) {
        transcript.segments = timedTurns.map(turn => ({
          ...turn, speaker: analysisResult.speakerRoles?.[turn.speakerId || turn.speaker] || turn.speakerId || turn.speaker || 'unknown',
        }));
        await transcript.save();
      }
    } else {
      analysisResult = alignCoverage(await provider.analyze({
        transcript: labelled, language: session.language, context: analysisContext,
      }), requiredPoints);
    }

    if (session.voiceRegistration && session.registrationStatus !== 'confirmed') {
      const extracted = !transcript.isPlaceholder && !analysisResult.isPlaceholder
        ? extractRegistration(analysisResult.registration, transcript.text) : {};
      session.registrationExtract = extracted;
      session.registrationStatus = Object.keys(extracted).length ? 'review' : 'unavailable';
    }

    const analysis = await AiAnalysis.findOneAndUpdate(
      { session: session._id },
      {
        session: session._id,
        transcript: transcript._id,
        provider: analysisResult.provider,
        model: analysisResult.model || '',
        isPlaceholder: Boolean(analysisResult.isPlaceholder),
        summary: analysisResult.summary,
        language: analysisResult.language,
        topics: analysisResult.topics,
        parentConcerns: analysisResult.parentConcerns,
        studentIntent: analysisResult.studentIntent,
        objections: analysisResult.objections,
        sentimentIndicators: analysisResult.sentimentIndicators,
        unansweredQuestions: analysisResult.unansweredQuestions,
        counsellorStrengths: analysisResult.counsellorStrengths,
        counsellorImprovements: analysisResult.counsellorImprovements,
        missedOpportunities: analysisResult.missedOpportunities,
        recommendations: analysisResult.recommendations,
        followUpActions: analysisResult.followUpActions,
        requiredPoints: analysisResult.requiredPoints,
        coveredPoints: analysisResult.coveredPoints,
        missedPoints: analysisResult.missedPoints,
        businessLoss: analysisResult.businessLoss,
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    await FollowUp.deleteMany({ session: session._id, source: 'ai', status: 'open' });
    if (analysis.followUpActions.length && !analysis.isPlaceholder) {
      await FollowUp.insertMany(
        analysis.followUpActions.map((item) => ({
          session: session._id,
          student: session.student || null,
          studentName: session.studentName || '',
          analysis: analysis._id,
          assignedTo: session.counsellor,
          action: item.action,
          priority: item.priority,
          status: 'open',
          source: 'ai',
          suggestedOwner: item.suggestedOwner,
        })),
      );
    }

    if (session.voiceRegistration && session.registrationStatus === 'review') {
      const body = automaticRegistrationBody(session.registrationExtract, session.directCall?.contactRole === 'parent' && session.recordingConsentAt && session.inputSource === 'audio' ? session.directCall.phone : '');
      if (body) {
        await session.save(); // persist extraction while session remains processing
        try {
          await confirmVoiceRegistration({user:{role:'counsellor'},counsellor:{_id:session.counsellor}},session._id,body,{automatic:true});
          return;
        } catch (error) {
          console.warn('Automatic registration requires review:', error.statusCode || 'database error');
        }
      }
    }
    session.status = 'completed';
    session.processingError = '';
    session.endedAt = session.endedAt || new Date();
    await session.save();
  } catch (error) {
    const message = env.pilot.enabled && !(error instanceof AppError)
      ? 'AI processing could not finish. Your recording is preserved. Contact your administrator or reprocess later.'
      : String(error.message || 'Processing failed').slice(0, 300);
    console.error('Session processing failed:', message);
    session.status = 'failed';
    session.processingError = message;
    await session.save();
  }
}

function mentions(points, text) {
  const key = text.toLowerCase();
  return points.some((item) => {
    const point = item.point.toLowerCase();
    return point === key || point.includes(key) || key.includes(point);
  });
}

export function alignCoverage(analysis, requiredPoints) {
  const coveredPoints = [...(analysis.coveredPoints || [])];
  const missedPoints = [...(analysis.missedPoints || [])];
  for (const point of requiredPoints) {
    if (mentions(coveredPoints, point) || mentions(missedPoints, point)) continue;
    missedPoints.push({
      point,
      lossReason: `This point was not covered. PW Vidyapeeth can lose this admission because the family did not hear: ${point}.`,
    });
  }
  const coveredCount = requiredPoints.filter((point) => mentions(coveredPoints, point)).length;
  const missedCount = requiredPoints.length - coveredCount;
  const businessLoss =
    analysis.businessLoss ||
    (requiredPoints.length
      ? `The admin set ${requiredPoints.length} points to be covered. ${coveredCount} were covered and ${missedCount} were missed.${
          missedCount
            ? ' PW Vidyapeeth will face a loss because the family left without those answers and may choose another institute.'
            : ' The required points were covered, so this conversation does not create that loss.'
        }`
      : '');
  return {
    ...analysis,
    requiredPoints,
    coveredPoints,
    missedPoints,
    businessLoss,
  };
}

