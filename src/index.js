import mongoose from 'mongoose';
import { createApp } from './app.js';
import { env, assertRuntimeConfig, aiConfigured } from './config/env.js';
import { connectDb } from './config/db.js';

assertRuntimeConfig();

await connectDb();
console.log('Connected to MongoDB');

const app = createApp();
const server = app.listen(env.port, () => {
  const ai = aiConfigured()
    ? `AI provider ${env.ai.provider} (${env.ai.analysisModel}); transcription: ${env.transcriptionProvider}`
    : 'AI is not fully configured. Check server provider and key settings.';
  console.log(`PW Vidyapeeth API listening on http://localhost:${env.port}`);
  console.log(ai);
});

async function shutdown() {
  server.close();
  await mongoose.disconnect();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

