const fields = { studentName:80, parentName:80, grade:40, relation:20, targetProgram:120, preferredLanguage:10, phone:25 };

export function normalizePhone(value) {
  const raw = String(value || '').trim();
  if (!/^[+\d\s()-]+$/.test(raw)) return '';
  const digits = raw.replace(/\D/g, '');
  const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  return /^[6-9]\d{9}$/.test(local) ? '+91' + local : '';
}

const compact = text => String(text || '').normalize('NFC').toLowerCase().replace(/\s+/g, '');

function evidenceFor(transcript, value) {
  const spoken = String(value || '').normalize('NFC');
  const at = transcript.normalize('NFC').indexOf(spoken);
  if (at < 0) return '';
  const quote = transcript.slice(Math.max(0, at - 20), Math.min(transcript.length, at + spoken.length + 20)).trim();
  return transcript.includes(quote) ? quote : transcript.slice(at, at + spoken.length);
}

function sameName(left, right) {
  const a = compact(left);
  const b = compact(right);
  return a.length >= 2 && b.length >= 2 && (a === b || a.includes(b) || b.includes(a));
}

// Names and facts that were actually spoken, even when the report omits them
// or writes them in a different script. Counsellor self-introductions are not family details.
export function spokenRegistration(transcript) {
  if (typeof transcript !== 'string' || !transcript.trim()) return {};
  const result = {};
  const put = (key, value) => {
    const spoken = String(value || '').trim();
    const evidence = evidenceFor(transcript, spoken);
    if (!spoken || spoken.length > fields[key] || !evidence) return;
    result[key] = { value: spoken, evidence };
  };
  const counsellorNames = [
    ...transcript.matchAll(/నా పేరు\s+([\p{L}\p{M}]{2,40})/gu),
    ...transcript.matchAll(/\bmy name is\s+([\p{L}\p{M}][\p{L}\p{M} ]{0,40})/giu),
  ].map(match => match[1].trim());
  const student = transcript.match(/([\p{L}\p{M}]{2,40})\s+వాళ్ళ\s+parents/u)
    || transcript.match(/([\p{L}\p{M}][\p{L}\p{M}'’.-]{1,40}?)['’]s parents/iu);
  if (student && !counsellorNames.some(name => sameName(name, student[1]))) put('studentName', student[1]);
  const grade = transcript.match(/\b(6th|7th|8th|9th|10th|11th|12th)\b/i) || transcript.match(/\bclass\s+([6-9]|1[0-2])\b/i);
  if (grade) put('grade', grade[1]);
  const courses = [];
  let courseAt = -1;
  let courseWord = '';
  for (const match of transcript.matchAll(/\b(MPC|BiPC|MEC|CEC|NEET|JEE)\b/gi)) {
    const label = match[1].toLowerCase() === 'bipc' ? 'BiPC' : match[1].toUpperCase();
    if (!courses.includes(label)) courses.push(label);
    if (courseAt < 0) { courseAt = match.index; courseWord = match[1]; }
  }
  if (courses.length && courseAt >= 0) {
    const value = courses.join(', ');
    const quote = transcript.slice(Math.max(0, courseAt - 20), Math.min(transcript.length, courseAt + courseWord.length + 20)).trim();
    if (value.length <= fields.targetProgram && transcript.includes(quote)) result.targetProgram = { value, evidence: quote };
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

