# Voice registration pilot — ElevenLabs + Groq

Deploy the matching frontend and backend feature branches in an isolated acceptance-testing environment first. This change is opt-in and leaves the existing provider path available for other deployments.

## Railway backend variables

Keep the existing database URI, JWT secret, upload directory and frontend origin. Add/replace these backend-only variables (values shown are examples except the provider/model names):

```dotenv
AI_PROVIDER=groq
GROQ_MODEL=openai/gpt-oss-120b
GROQ_API_KEY=<your Groq project key>
TRANSCRIPTION_PROVIDER=elevenlabs
ELEVENLABS_MODEL=scribe_v3
ELEVENLABS_API_KEY=<your ElevenLabs key>
PILOT_ENABLED=true
PILOT_ID=voice-uat-v1
PILOT_DAYS=30
PILOT_AUDIO_MINUTES=300
PILOT_ANALYSIS_REQUESTS=100
PILOT_MAX_RECORDING_SECONDS=600
PILOT_MAX_INPUT_BYTES=65536
PILOT_MAX_OUTPUT_TOKENS=8000
```

Only the two API keys and AI_PROVIDER=groq are required if other pilot settings are unset; the defaults above apply. GROQ_MODEL overrides legacy AI_ANALYSIS_MODEL in Groq mode. Do not put secrets in Git, Vercel client variables, screenshots or chat. Verify your account has access to both model IDs. Use project/restricted keys where possible, set your provider spending/rate controls and disable automatic recharge or overage where supported. This app quota is not a provider billing guarantee. Select a lower audio allowance if the ElevenLabs subscription has fewer minutes. Groq applies account-level token and request limits in addition to application limits. A large transcript or concurrent requests can exceed the free tier even before the app quota is used. There is no automatic paid fallback; reduce recording length for acceptance tests and retry after the provider rate limit resets.

The root Dockerfile installs FFmpeg; use Railway's Dockerfile builder (or install FFmpeg in the existing builder). Configure persistent storage mounted at the existing UPLOAD_DIR before pilot testing; do not replace or reinitialize the live user database. Run one backend replica while the existing in-process job worker remains in use. Do not change the production deployment or run seed scripts against the client database just to test.

## Workflow

Audio is decoded to bounded 16 kHz PCM, reserved against the shared pilot allowance, sent to ElevenLabs Scribe v3, then the transcript and bounded diarized speaker samples are analyzed with a single Groq GPT-OSS 120B request. The existing admin-configured guidelines and registration evidence checks are retained. Complete, valid new identities follow the existing automatic registration logic; uncertain/conflicting details go to review. Existing matching profiles/admission stage are reused. Normal phone-dialer sessions still require the existing recording/upload path; this is not an automatic SIM-call recorder.

The shared counter lives in MongoDB, starts on first attempted use, and does not automatically reset on expiry. Every attempted request reserves capacity before provider access; failures may consume quota to avoid unbounded charges. Reprocessing an existing ElevenLabs transcript reserves analysis only. The administrator can inspect usage in Settings. Recording and existing report data remain stored even when processing is blocked or fails. If a restart interrupts an in-process background job, retry the session.

## UAT checklist

1. Verify both keys on Railway, confirm `/api/health` has `aiConfigured: true` (presence only, not key validation).
2. Use a consented synthetic demo conversation in Telugu, English and mixed languages. Verify transcript text, roles and timestamps, all configured guidelines exactly once, concerns, performance and follow-up fields.
3. Check identity fields are not invented, automatic registration works with complete evidence, and absent/ambiguous fields require review. Repeat the same parent/student and check no duplicate and no stage overwrite.
4. With test-only quota settings, run concurrent requests and verify shared cap and expiry, no new provider call on rejection, recording retained, previous report preserved, and admin-only usage display.
5. Test invalid keys, provider rate/credit limits, malformed recordings, oversize recordings and retry. Validate end-to-end in staging with valid credentials before client rollout.

Local integration tests with real MongoDB require an isolated local replica set and TEST_MONGO_URI; never aim destructive fixture tests at a company database. Run npm test, then frontend npm run build. The tests mock provider calls and do not consume live credits.
