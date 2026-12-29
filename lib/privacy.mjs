// Best-effort minimization, not anonymization: prose can still identify people.
// Deliberately keep dates, course names and small numbers used in answers.
export function redactAiText(value) {
  return String(value ?? "")
    .replace(/(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/gu, "[证件号码已隐藏]")
    .replace(/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/gu, "[手机号码已隐藏]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[邮箱已隐藏]")
    .replace(/(?:微信(?:号)?|微\s*信|QQ(?:号)?|扣扣|学号)\s*[:：]?\s*[A-Za-z0-9_-]{5,}/giu, "[联系或学号信息已隐藏]");
}

// Copy only the text fields needed by analysis. The browser retains originals
// for provenance; quotation validation uses this same redacted copy as the AI.
export function minimizeAiEvidence(evidence = {}) {
  const copy = record => {
    const { author, avatar, url, images, ...rest } = record || {};
    for (const field of ["text", "answerText", "title", "context"]) {
      if (typeof rest[field] === "string") rest[field] = redactAiText(rest[field]);
    }
    if (Array.isArray(rest.statements)) rest.statements = rest.statements.map(copy);
    return rest;
  };
  return {
    ...evidence,
    query: redactAiText(evidence.query),
    school: redactAiText(evidence.school),
    sources: (Array.isArray(evidence.sources) ? evidence.sources : []).map(copy),
  };
}
