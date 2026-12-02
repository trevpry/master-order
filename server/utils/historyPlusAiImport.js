// Server-side equivalent of client/src/modules/history-plus/utils/aiImportNormalization.js.
const repairUnescapedQuotesForKeys = (rawText, keys) => {
  let text = rawText;
  const nextNonWhitespace = (value, index) => {
    while (index < value.length && /\s/.test(value[index])) index += 1;
    return value[index] || null;
  };

  for (const key of keys) {
    const keyPattern = new RegExp(`"${key}"\\s*:\\s*"`, 'g');
    let match;
    while ((match = keyPattern.exec(text)) !== null) {
      let i = match.index + match[0].length;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          if ([',', '}', ']'].includes(nextNonWhitespace(text, i + 1))) break;
          text = `${text.slice(0, i)}'${text.slice(i + 1)}`;
          keyPattern.lastIndex = i + 1;
        }
        i += 1;
      }
    }
  }
  return text;
};

const parseHistoryPlusAiImportJson = (rawText) => {
  if (typeof rawText !== 'string' || !rawText.trim()) throw new Error('Please enter valid JSON data');
  try {
    return JSON.parse(rawText);
  } catch {
    return JSON.parse(repairUnescapedQuotesForKeys(rawText, ['details', 'description']));
  }
};

const normalizeDetails = (value) => (typeof value === 'string' ? value.replaceAll('"', "'") : value);

const normalizeHistoryPlusAiImportSuggestion = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('JSON must be an object');
  const source = payload.suggestion || (payload.action ? payload : null);
  if (!source || typeof source !== 'object') throw new Error('Invalid JSON format: missing action field');

  const suggestion = {
    action: source.action,
    confidence: source.confidence,
    reasoning: source.reasoning,
    existingEventTitle: source.existingEventTitle,
    newEventSuggestion: source.newEventSuggestion,
    alternativeAction: source.alternativeAction,
    newCategorySuggestion: source.newCategorySuggestion ?? payload.newCategorySuggestion
  };
  if (suggestion.newEventSuggestion && typeof suggestion.newEventSuggestion === 'object') {
    suggestion.newEventSuggestion = {
      ...suggestion.newEventSuggestion,
      details: normalizeDetails(suggestion.newEventSuggestion.details)
    };
  }
  return suggestion;
};

module.exports = { parseHistoryPlusAiImportJson, normalizeHistoryPlusAiImportSuggestion };
