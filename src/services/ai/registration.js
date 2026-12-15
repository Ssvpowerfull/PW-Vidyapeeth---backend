const fields = { studentName:80, parentName:80, grade:40, relation:20, targetProgram:120, preferredLanguage:10, phone:25 };

export function normalizePhone(value) {
  const raw = String(value || '').trim();
  if (!/^[+\d\s()-]+$/.test(raw)) return '';
  const digits = raw.replace(/\D/g, '');
  const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(local) ? '+91' + local : '';
}

const compact = text => String(text || '').normalize('NFC').toLowerCase().replace(/\s+/g, '');

function sameName(left, right) {
  const a = compact(left);
  const b = compact(right);
  return a.length >= 2 && b.length >= 2 && (a === b || a.includes(b) || b.includes(a));
}

const STOP_WORDS = new Set(['and', 'who', 'he', 'she', 'the', 'from', 'calling', 'i', 'is', 'my', 'నేను', 'అండి', 'అని', 'అవును', 'మేమ్', 'మేడం', 'sir', 'madam', 'maam', 'physicswallah']);
const GENERIC_NAMES = new Set(['parent', 'parents', 'student', 'పేరెంట్', 'పేరెంట్స్', 'hostel', 'హాస్టల్', 'hello', 'హలో', 'name', 'పేరు']);

function takeName(raw) {
  const words = String(raw || '').split(/[.,;:!?।]/)[0].trim().split(/\s+/);
  const kept = [];
  for (const word of words) {
    const clean = word.replace(/^[^\p{L}\p{M}]+|[^\p{L}\p{M}'’-]+$/gu, '');
    if (!clean || STOP_WORDS.has(clean.toLowerCase())) break;
    kept.push(clean);
    if (kept.length === 4) break;
  }
  return kept.join(' ').trim();
}

function usableName(raw, blocked) {
  const name = takeName(raw);
  if (name.length < 2 || GENERIC_NAMES.has(compact(name))) return '';
  if (blocked.some(item => sameName(item, name))) return '';
  return name;
}

function quoteAt(transcript, index, length) {
  const quote = transcript.slice(Math.max(0, index - 20), Math.min(transcript.length, index + length + 20)).trim();
  return transcript.includes(quote) ? quote : transcript.slice(index, index + length);
}

function assign(result, transcript, key, value, evidence) {
  const spoken = String(value || '').trim();
  const quote = String(evidence || '').trim();
  if (!spoken || spoken.length > fields[key] || !quote || !transcript.includes(quote)) return;
  if (['studentName', 'parentName'].includes(key) && !compact(quote).includes(compact(spoken))) return;
  result[key] = { value: spoken, evidence: quote };
}

function introductions(transcript) {
  const counsellor = [];
  const parents = [];
  const patterns = [
    /నా పేరు\s+([\p{L}\p{M}][\p{L}\p{M}'’-]{0,20}(?:\s+[\p{L}\p{M}][\p{L}\p{M}'’-]{0,20}){0,3})/gu,
    /\bmy name is\s+([\p{L}\p{M}][\p{L}\p{M}'’-]{0,20}(?:\s+[\p{L}\p{M}][\p{L}\p{M}'’-]{0,20}){0,3})/giu,
    /मेरा नाम\s+([\p{L}\p{M}][\p{L}\p{M}'’-]{0,20}(?:\s+[\p{L}\p{M}][\p{L}\p{M}'’-]{0,20}){0,3})/gu,
  ];
  for (const pattern of patterns) {
    for (const match of transcript.matchAll(pattern)) {
      const name = takeName(match[1]);
      if (!name) continue;
      const nameAt = transcript.indexOf(name, match.index);
      const immediate = transcript.slice(nameAt + name.length, nameAt + name.length + 32);
      const wider = transcript.slice(nameAt + name.length, nameAt + name.length + 70);
      const institute = /PhysicsWallah|విద్యాపీఠ|కాల్ చేస్తున్న/i.test(wider);
      const ownChild = /^\s+and\s+my\s+(?:son|daughter|child)\b/i.test(immediate)
        || /నేను\s+(?:అతని|ఆమె|వాళ్ళ|వాళ్ల)\s+(?:నాన్న|అమ్మ|తండ్రి|తల్లి)/u.test(wider)
        || /\bI am\s+(?:his|her|their)\s+(?:father|mother|dad|mom|mum|mummy|guardian)\b/i.test(wider);
      if (!institute && ownChild) parents.push({ name, index: match.index, length: match[0].length });
      else counsellor.push(name);
    }
  }
  return { counsellor, parents };
}

function namedMatch(transcript, patterns, blocked) {
  for (const pattern of patterns) {
    const match = transcript.match(pattern);
    if (!match) continue;
    const name = usableName(match[1], blocked);
    if (!name) continue;
    return { name, index: match.index, length: match[0].length };
  }
  return null;
}

// Names and facts that were actually spoken, even when the report omits them
// or writes them in a different script. Counsellor self-introductions are not family details.
export function spokenRegistration(transcript) {
  if (typeof transcript !== 'string' || !transcript.trim()) return {};
  const result = {};
  const { counsellor, parents } = introductions(transcript);
  const student = namedMatch(transcript, [
    /\b(?:son|daughter|child|student)(?:'s|’s)?\s+name\s+is\s+([\p{L}\p{M}][\p{L}\p{M}'’ -]{0,60})/iu,
    /(?:కొడుకు|కూతురు|పాప|పిల్ల|అబ్బాయి|అమ్మాయి|స్టూడెంట్)\s+పేరు\s+([\p{L}\p{M}][\p{L}\p{M}'’ .-]{0,40})/u,
    /([\p{L}\p{M}][\p{L}\p{M}.]{1,40})\s+(?:వాళ్ళ|వాళ్ల)\s+(?:పేరెంట్స్|పేరెంట్|parents|parent)(?![\p{L}\p{M}])/u,
    /([\p{L}\p{M}][\p{L}\p{M}'’.-]{0,40})['’]s\s+parents?\b/iu,
    /\bparents?\s+of\s+([\p{L}\p{M}][\p{L}\p{M}'’ -]{0,40})/iu,
  ], counsellor);
  if (student) assign(result, transcript, 'studentName', student.name, quoteAt(transcript, student.index, student.length));
  const parentIntro = parents.find(item => usableName(item.name, counsellor));
  const parent = parentIntro
    ? { name: parentIntro.name, index: parentIntro.index, length: parentIntro.length }
    : namedMatch(transcript, [
      /\b(?:father|mother|parent)(?:'s|’s)?\s+name\s+is\s+([\p{L}\p{M}][\p{L}\p{M}'’ -]{0,60})/iu,
      /(?:నాన్న|అమ్మ|తండ్రి|తల్లి|పేరెంట్)\s+పేరు\s+([\p{L}\p{M}][\p{L}\p{M}'’ .-]{0,40})/u,
    ], counsellor);
  if (parent && (!student || !sameName(parent.name, student.name))) assign(result, transcript, 'parentName', parent.name, quoteAt(transcript, parent.index, parent.length));
  const grade = transcript.match(/\b(6th|7th|8th|9th|10th|11th|12th)\b/i)
    || transcript.match(/\bclass\s+([6-9]|1[0-2])\b/i)
    || transcript.match(/([6-9]|1[0-2])\s*వ\s*(?:తరగతి|క్లాస్)/u);
  if (grade) {
    const value = /వ/.test(grade[0]) ? grade[1] + 'th' : grade[1];
    assign(result, transcript, 'grade', value, quoteAt(transcript, grade.index, grade[0].length));
  }
  const courseLabels = [
    [/\bMPC\b/giu, 'MPC'], [/\bBiPC\b/giu, 'BiPC'], [/\bMEC\b/giu, 'MEC'], [/\bCEC\b/giu, 'CEC'], [/\bNEET\b/giu, 'NEET'], [/\bJEE\b/giu, 'JEE'],
    [/ఎంపీసీ/gu, 'MPC'], [/బైపీసీ|బిపిసీ/gu, 'BiPC'], [/ఎంఈసీ/gu, 'MEC'], [/సీఈసీ/gu, 'CEC'], [/నీట్/gu, 'NEET'], [/జేఈఈ/gu, 'JEE'],
  ];
  const courses = [];
  let courseAt = -1;
  let courseLength = 0;
  for (const [pattern, label] of courseLabels) {
    const match = pattern.exec(transcript);
    if (!match || courses.includes(label)) continue;
    courses.push(label);
    if (courseAt < 0) { courseAt = match.index; courseLength = match[0].length; }
  }
  if (courses.length && courseAt >= 0) assign(result, transcript, 'targetProgram', courses.join(', '), quoteAt(transcript, courseAt, courseLength));
  const relations = [
    [/\bI am\s+(?:his|her|their)\s+(?:father|dad|daddy)\b/iu, 'father'],
    [/\bI am\s+(?:his|her|their)\s+(?:mother|mom|mum|mummy)\b/iu, 'mother'],
    [/\bI am\s+(?:his|her|their)\s+guardian\b/iu, 'guardian'],
    [/నేను\s+(?:అతని|ఆమె|వాళ్ళ|వాళ్ల)\s+(?:నాన్న|తండ్రి)(?![\p{L}\p{M}])/u, 'father'],
    [/నేను\s+(?:అతని|ఆమె|వాళ్ళ|వాళ్ల)\s+(?:అమ్మ|తల్లి)(?![\p{L}\p{M}])/u, 'mother'],
  ];
  for (const [pattern, value] of relations) {
    const match = transcript.match(pattern);
    if (!match) continue;
    assign(result, transcript, 'relation', value, quoteAt(transcript, match.index, match[0].length));
    break;
  }
  const phoneWord = /phone|mobile|whatsapp|number|ఫోన్|మొబైల్|నంబర్|నెంబర్/iu;
  for (const match of transcript.matchAll(/(?<!\d)([6-9]\d{9})(?!\d)/g)) {
    const around = transcript.slice(Math.max(0, match.index - 30), Math.min(transcript.length, match.index + match[0].length + 30));
    if (!phoneWord.test(around)) continue;
    assign(result, transcript, 'phone', match[1], quoteAt(transcript, match.index, match[0].length));
    break;
  }
  const language = transcript.match(/(?:language|భాష)\s*(?:is|=|:)?\s*(telugu|english|తెలుగు|ఇంగ్లీష్|mixed)/iu);
  if (language) {
    const word = language[1].toLowerCase();
    const value = word === 'english' || language[1] === 'ఇంగ్లీష్' ? 'en' : word === 'mixed' ? 'mixed' : 'te';
    assign(result, transcript, 'preferredLanguage', value, quoteAt(transcript, language.index, language[0].length));
  }
  return result;
}

export function extractRegistration(raw, transcript) {
  const result = {};
  if (typeof transcript !== 'string') return result;
  const normalized = text => text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
  for (const [key, max] of Object.entries(fields)) {
    const field = raw?.[key];
    const value = typeof field?.value === 'string' ? field.value.trim() : '';
    const evidence = typeof field?.evidence === 'string' ? field.evidence.trim() : '';
    if (!value || value.length > max || !evidence || !transcript.includes(evidence)) continue;
    if (['studentName','parentName','targetProgram'].includes(key) && !normalized(evidence).includes(normalized(value))) continue;
    if (key === 'relation' && !['mother','father','guardian','other'].includes(value)) continue;
    if (key === 'preferredLanguage' && !['en','te','mixed'].includes(value)) continue;
    if (key === 'phone' && (!normalizePhone(value) || !evidence.replace(/\D/g,'').includes(normalizePhone(value).slice(3)))) continue;
    result[key] = { value, evidence };
  }
  const blocked = introductions(transcript).counsellor;
  if (result.studentName && blocked.some(name => sameName(name, result.studentName.value))) delete result.studentName;
  for (const [key, field] of Object.entries(spokenRegistration(transcript))) {
    if (!result[key]) result[key] = field;
  }
  return result;
}

// Only complete, evidence-backed profiles qualify for unattended registration.
export function automaticRegistrationBody(extracted, verifiedParentPhone = '') {
  const value = key => extracted?.[key]?.value || '';
  const body = {studentName:value('studentName'),parentName:value('parentName'),grade:value('grade'),relation:value('relation'),phone:normalizePhone(value('phone')),targetProgram:value('targetProgram'),preferredLanguage:value('preferredLanguage') || 'mixed'};
  const metadataPhone = normalizePhone(verifiedParentPhone);
  if (metadataPhone && body.phone && body.phone !== metadataPhone) return null;
  if (metadataPhone && !body.phone) body.phone = metadataPhone;
  if (body.studentName.length < 2 || body.parentName.length < 2 || !body.grade || !body.phone || !['father','mother','guardian','other'].includes(body.relation)) return null;
  return body;
}

