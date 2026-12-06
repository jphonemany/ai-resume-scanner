// The AI reads text from third-party job pages, so a page can hide instructions
// that change what the AI returns ("prompt injection"). These helpers force every
// AI response into the exact shape the page expects: scores become whole numbers
// from 0 to 100, ids become valid job indexes, and text fields become plain,
// length-limited strings. The page also escapes everything before display.

function score(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

function text(value, max = 600) {
  if (value === null || value === undefined) return '';
  return String(typeof value === 'object' ? '' : value).slice(0, max);
}

function textList(value, maxItems = 8, maxLength = 600) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxItems).map(v => text(v, maxLength)).filter(Boolean);
}

function jobIndex(value, jobCount) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n < jobCount ? n : null;
}

function sanitizeAnalysis(raw, jobCount) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const seen = new Set();
  const jobs = (Array.isArray(data.jobs) ? data.jobs : [])
    .map(job => {
      const j = job && typeof job === 'object' ? job : {};
      const id = jobIndex(j.id, jobCount);
      if (id === null || seen.has(id)) return null;
      seen.add(id);
      return {
        id,
        title: text(j.title, 200),
        resume_match_score: score(j.resume_match_score),
        preference_match_score: score(j.preference_match_score),
        overall_score: score(j.overall_score),
        strengths: textList(j.strengths),
        gaps: textList(j.gaps),
        resume_recommendations: textList(j.resume_recommendations)
      };
    })
    .filter(Boolean);

  const best = data.best_fit && typeof data.best_fit === 'object' ? data.best_fit : {};
  const bestId = jobIndex(best.id, jobCount);
  return {
    jobs,
    best_fit: bestId === null ? null : { id: bestId, reason: text(best.reason, 1000) },
    general_resume_feedback: textList(data.general_resume_feedback)
  };
}

function sanitizeTailored(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    tailored_resume: text(data.tailored_resume, 20000),
    changes_made: textList(data.changes_made, 10)
  };
}

/** Wraps untrusted text in tags the AI is told to treat as data, and stops it from closing the tag early. */
function fence(tag, value) {
  const cleaned = String(value || '').replace(new RegExp(`</?\\s*${tag}`, 'gi'), '[removed tag]');
  return `<${tag}>\n${cleaned}\n</${tag}>`;
}

module.exports = { score, text, textList, sanitizeAnalysis, sanitizeTailored, fence };
