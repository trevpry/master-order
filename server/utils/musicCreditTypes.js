const NON_PERFORMER_ROLE = /\b(?:compos(?:er|ed|ition)|music by|writ(?:er|ten)|songwrit(?:er|ing)|words by|lyric(?:ist|s)?|librett(?:ist|o)|arrang(?:er|ed|ement)|orchestrat(?:or|ed|ion)|author|poet|adapt(?:ed|er|ation)|translat(?:or|ed|ion)|producer|engineer)\b/i;

function isPerformanceCredit(typeName) {
  return Boolean(String(typeName || '').trim()) && !NON_PERFORMER_ROLE.test(String(typeName).replace(/[-_]/g, ' '));
}

module.exports = { isPerformanceCredit };
