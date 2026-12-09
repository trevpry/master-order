const { normalizeTitleForExactMatch } = require('./titleMatching');

function matchesBookSubtitle(first, second) {
  const firstTitle = normalizeTitleForExactMatch(first);
  const secondTitle = normalizeTitleForExactMatch(second);
  if (!firstTitle || !secondTitle) return false;
  const firstParts = String(first || '').split(':');
  const secondParts = String(second || '').split(':');
  return Boolean((firstParts.length > 1 && firstParts.slice(1).join(':').trim() &&
      normalizeTitleForExactMatch(firstParts[0]) === secondTitle) ||
    (secondParts.length > 1 && secondParts.slice(1).join(':').trim() &&
      normalizeTitleForExactMatch(secondParts[0]) === firstTitle));
}

module.exports = { matchesBookSubtitle };
