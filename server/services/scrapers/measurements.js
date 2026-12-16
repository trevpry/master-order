function convertMeasurement(value, unit, source) {
  if (!value) return null;
  const text = value.replace(/\s+/g, ' ').trim().replace(/[\u2018\u2019\u2032]/g, "'").replace(/[\u201c\u201d\u2033]/g, '"');
  let converted;
  const metric = text.match(/^(\d+(?:\.\d+)?)\s*(cm|kg)$/i);
  if (metric && metric[2].toLowerCase() === (unit === 'weight' ? 'kg' : 'cm')) {
    converted = Number(metric[1]);
  } else if (unit === 'height') {
    const match = text.match(/^(\d+(?:\.\d+)?)\s*(?:'|ft\.?|feet)(?:\s*(\d+(?:\.\d+)?)\s*(?:"|in\.?|inches)?)?$/i);
    if (match && (!match[2] || (Number.isInteger(Number(match[1])) && Number(match[2]) < 12))) {
      converted = Number(match[1]) * 30.48 + Number(match[2] || 0) * 2.54;
    }
  } else {
    const pattern = unit === 'weight'
      ? /^(\d+(?:\.\d+)?)\s*(?:(?:lb|lbs|pounds)\.?)?$/i
      : /^(\d+(?:\.\d+)?)\s*(?:"|(?:in|inch|inches)\.?)?$/i;
    const match = text.match(pattern);
    if (match) converted = Number(match[1]) * (unit === 'weight' ? 0.45359237 : 2.54);
  }
  if (!Number.isFinite(converted) || converted <= 0) {
    throw new Error(`${source}: invalid ${unit} measurement "${value}"`);
  }
  return unit === 'length' ? Math.round(converted * 100) / 100 : Math.round(converted);
}

module.exports = { convertMeasurement };
