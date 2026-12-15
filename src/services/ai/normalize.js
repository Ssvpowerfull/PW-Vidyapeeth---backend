const PRIORITIES = new Set(['low', 'medium', 'high']);
const LANGUAGES = new Set(['en', 'te', 'mixed']);
const OWNERS = new Set(['counsellor', 'student', 'parent']);
const SPEAKERS = new Set(['counsellor', 'parent', 'student', 'unknown']);

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item || '').trim()).filter(Boolean);
}

function priority(value, fallback = 'medium') {
  return PRIORITIES.has(value) ? value : fallback;
}

export function normalizeAnalysis(input, fallbackLanguage = 'mixed') {
  const src = input && typeof input === 'object' ? input : {};
  const language = LANGUAGES.has(src.language) ? src.language : fallbackLanguage;
  const studentIntent = src.studentIntent && typeof src.studentIntent === 'object' ? src.studentIntent : {};

  const parentConcerns = Array.isArray(src.parentConcerns)
    ? src.parentConcerns
        .map((item) => {
          if (typeof item === 'string') return { concern: item.trim(), severity: 'medium' };
          if (!item || typeof item !== 'object') return null;
          const concern = String(item.concern || item.text || '').trim();
          if (!concern) return null;
          return { concern, severity: priority(item.severity) };
        })
        .filter(Boolean)
    : [];

  const objections = Array.isArray(src.objections)
    ? src.objections
        .map((item) => {
          if (typeof item === 'string') return { objection: item.trim(), status: 'open' };
          if (!item || typeof item !== 'object') return null;
          const objection = String(item.objection || item.text || '').trim();
          if (!objection) return null;
          return { objection, status: item.status === 'addressed' ? 'addressed' : 'open' };
        })
        .filter(Boolean)
    : [];

  const sentimentIndicators = Array.isArray(src.sentimentIndicators)
    ? src.sentimentIndicators
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const aspect = String(item.aspect || '').trim();
          const indicator = String(item.indicator || item.note || '').trim();
          if (!aspect || !indicator) return null;
          return { aspect, indicator, intensity: priority(item.intensity) };
        })
        .filter(Boolean)
    : [];

  const followUpActions = Array.isArray(src.followUpActions)
    ? src.followUpActions
        .map((item) => {
          if (typeof item === 'string') {
            return { action: item.trim(), priority: 'medium', suggestedOwner: 'counsellor' };
          }
          if (!item || typeof item !== 'object') return null;
          const action = String(item.action || '').trim();
          if (!action) return null;
          return {
            action,
            priority: priority(item.priority),
            suggestedOwner: OWNERS.has(item.suggestedOwner) ? item.suggestedOwner : 'counsellor',
          };
        })
        .filter(Boolean)
    : [];

  return {
    summary: String(src.summary || '').trim(),
    language,
    topics: stringList(src.topics),
    parentConcerns,
    studentIntent: {
      summary: String(studentIntent.summary || '').trim(),
      signals: stringList(studentIntent.signals),
    },
    objections,
    sentimentIndicators,
    unansweredQuestions: stringList(src.unansweredQuestions),
    counsellorStrengths: stringList(src.counsellorStrengths),
    counsellorImprovements: stringList(src.counsellorImprovements),
    missedOpportunities: stringList(src.missedOpportunities),
    recommendations: stringList(src.recommendations),
    followUpActions,
    requiredPoints: stringList(src.requiredPoints),
    coveredPoints: pairList(src.coveredPoints, 'evidence'),
    missedPoints: pairList(src.missedPoints, 'lossReason'),
    businessLoss: String(src.businessLoss || '').trim(),
    speakers: speakerTurns(src.speakers),
    speakerRoles: Object.fromEntries(Object.entries(src.speakerRoles && typeof src.speakerRoles === 'object' ? src.speakerRoles : {}).filter(([key, value]) => /^speaker_\d+$/.test(key) && SPEAKERS.has(value))),
    registration: src.registration && typeof src.registration === 'object' ? src.registration : null,
  };
}

export function speakerTurns(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const text = String(item.text || '')
        .replace(/^\s*(counsellor|parent|student|కౌన్సెలర్|తల్లిదండ్రులు|విద్యార్థి)\s*:\s*/i, '')
        .trim();
      if (!text) return null;
      const raw = String(item.speaker || '').toLowerCase();
      return { speaker: SPEAKERS.has(raw) ? raw : 'unknown', text };
    })
    .filter(Boolean);
}

function pairList(value, extraKey) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const point = String(item.point || '').trim();
      const extra = String(item[extraKey] || '').trim();
      if (!point) return null;
      return { point, [extraKey]: extra };
    })
    .filter(Boolean);
}

export function mapDetectedLanguage(code, hint = 'mixed') {
  const raw = String(code || '').toLowerCase();
  if (raw === 'te' || raw.startsWith('telugu')) return 'te';
  if (raw === 'en' || raw.startsWith('english')) return 'en';
  if (hint === 'en' || hint === 'te') return hint;
  return 'mixed';
}

export const ANALYSIS_SYSTEM_PROMPT = `You are an admissions counselling analyst for PW Vidyapeeth.
The transcript may be Telugu, English, or a mix, including code-switching.
The counsellor does not label who is speaking. Identify the counsellor, parent, and student from the words, and from context.studentName and context.parentName.
If an earlier step already split the transcript into turns marked counsellor, parent, or student, those marks were identified from the conversation. Use them when you attribute concerns, intent, and strengths.
Do not assume the counsellor or the family spoke only English.
Quote important phrases in the original language when it helps the counsellor.
The user message includes requiredPoints. These are the points an admin said must be covered in the conversation.
Judge each required point only from the transcript. The points are English titles. The call may be Telugu, English, or both. A point is covered when the counsellor addressed that subject in either language, including a partial explanation. Do not require the English title to be spoken: a Telugu explanation of fees covers an English fee point. Mark a point missed only when that subject is absent. Do not contradict the summary. If the summary says a subject was discussed, the matching point is covered.
The user message may include context.referenceScript ({ title, content }). It is the institute's official counselling script, kept word for word by the admin. Treat it as reference material only:
- It is not a list of required points. Coverage is judged only against requiredPoints, and coveredPoints and missedPoints must only contain requiredPoints.
- Check every fact the counsellor states against it: exam names and levels, paper patterns, marking, target scores, cutoffs, attendance, study hours, test schedule, the parent's role, and any policy. Also check claims, promises and conclusions, not only numbers: for example, saying a practice target guarantees a seat or an IIT, or that an exam leads somewhere it does not, contradicts the script even when the number itself is right. When the counsellor says something that contradicts the script, add an item to counsellorImprovements that starts with "Script check:", quotes what the counsellor said, and gives the correct fact from the script. Check every statement separately; one sentence can hold several errors.
- When the counsellor explained a part of the script correctly and clearly, you may credit it in counsellorStrengths. Never credit a statement that contains a "Script check:" error.
- When the family's situation made an important part of the script relevant and the counsellor did not explain it, add it to missedOpportunities and name the script section.
- Use the script's facts in recommendations and followUpActions where they help. Never claim the counsellor said something that is only in the script.
Return one JSON object with these keys:
summary (string),
language ("en" | "te" | "mixed"),
topics (string[]),
parentConcerns (array of { concern, severity: "low"|"medium"|"high" }),
studentIntent ({ summary, signals: string[] }),
objections (array of { objection, status: "open"|"addressed" }),
sentimentIndicators (array of { aspect, indicator, intensity: "low"|"medium"|"high" }),
unansweredQuestions (string[]),
counsellorStrengths (string[]),
counsellorImprovements (string[]),
missedOpportunities (string[]),
recommendations (string[]),
followUpActions (array of { action, priority: "low"|"medium"|"high", suggestedOwner: "counsellor"|"student"|"parent" }),
requiredPoints (string[], copy the admin list),
coveredPoints (array of { point, evidence } for required points that were actually discussed),
missedPoints (array of { point, lossReason } for required points that were not discussed),
businessLoss (string).
businessLoss must say how many points the admin set, how many were covered, how many were missed, and why PW Vidyapeeth will face a loss when points are missed. Example: "The admin set 8 points to be covered. 5 were covered and 3 were missed. PW Vidyapeeth will face a loss because the family left without the fee, scholarship, and hostel answers and may choose another institute."
Each lossReason must explain the business loss for that missed point. Do not invent facts that are not supported by the transcript or by a missed required point.`;

export const SPEAKER_SYSTEM_PROMPT = `You identify who is speaking in a PW Vidyapeeth counselling conversation.
The transcript may be Telugu, English, or a mix. The counsellor did not type speaker labels.
Return only a JSON object: {"speakers":[{"speaker":"counsellor"|"parent"|"student"|"unknown","text":"..."}]}
Split the transcript into speaking turns in order. Keep each turn's original words. Do not summarise and do not add prefixes such as "Counsellor:", "Parent:", or "Student:".
If those prefixes are already in the text, drop the prefix and keep the words.
counsellor is the institute staff explaining the program, fees, hostel, placements, or the next step.
parent is the adult asking about cost, safety, scholarship, or documents. context.parentName is that person when the name is used.
student is the young person talking about their own course, rank, or studies. context.studentName is that person when the name is used.
Use unknown only when the turn could belong to more than one person.`;


export const REGISTRATION_PROMPT = `For this voice registration session, also include a registration key. Each of studentName, parentName, grade, relation, targetProgram, preferredLanguage and phone is either null or {value, evidence}. Copy value in the same script as the transcript. Do not translate a Telugu name into English. Evidence must be a short exact quote that contains value. studentName is X when the call says "X వాళ్ళ parents", "X వాళ్ళ పేరెంట్", "X's parent", "X's parents", "parents of X", "my son name is X", "my daughter name is X", or "పాప/కొడుకు/కూతురు పేరు X". parentName is the speaker only in "my name is X and my son/daughter name is ...", or the person named by "father/mother/parent name is X" or "నాన్న/అమ్మ/తండ్రి/తల్లి పేరు X". Grade may be 6th–12th, class 10, or 10వ తరగతి. targetProgram may be MPC, BiPC, MEC, CEC, NEET, JEE, or ఎంపీసీ, బైపీసీ, నీట్. relation is father, mother, or guardian only when the speaker says so, including నాన్న, అమ్మ, తండ్రి, or తల్లి. phone is a mobile spoken next to phone, mobile, number, ఫోన్, or నంబర్. preferredLanguage is en, te, or mixed only when language or భాష is spoken. Never use "నా పేరు", "my name is", or "मेरा नाम" as the student, and use it as the parent only when that same sentence names their son or daughter. If a detail is not spoken, return null. Do not invent any information.`;
