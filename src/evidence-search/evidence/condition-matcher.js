'use strict';

function scalar(value) {
  if (value == null) return null;
  if (typeof value === 'string') return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  return value;
}

function getField(candidate, field) {
  if (field === 'text') return [candidate.title,candidate.excerpt].filter(v=>typeof v==='string'&&v.trim()).join(' ');
  const parts = field.split('.');
  let current = candidate;
  for (const part of parts) current = current?.[part];
  if (current === undefined) current = candidate.fields?.[field];
  return current;
}

function finiteNumeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const n=Number(value);return Number.isFinite(n)?n:null;
}
function compare(actual, condition) {
  const expected = condition.normalized_value;
  const normalizedActual = Array.isArray(actual) ? actual.map(scalar) : scalar(actual);
  switch (condition.operator) {
    case 'EXISTS': return actual !== undefined && actual !== null && actual !== '';
    case 'EQ': return normalizedActual !== null && normalizedActual !== '' && expected != null && normalizedActual === scalar(expected);
    case 'CONTAINS': {
      if (Array.isArray(normalizedActual)) return normalizedActual.includes(scalar(expected));
      return normalizedActual != null && expected != null && String(scalar(expected)).length > 0 && String(normalizedActual).includes(String(scalar(expected)));
    }
    case 'IN': {
      const list = Array.isArray(expected) ? expected.map(scalar) : [scalar(expected)];
      return normalizedActual != null && normalizedActual !== '' && list.includes(normalizedActual);
    }
    case 'GTE':
    case 'LTE': {
      const a=finiteNumeric(actual),b=finiteNumeric(expected);
      return a!==null&&b!==null&&(condition.operator==='GTE'?a>=b:a<=b);
    }
    case 'BETWEEN': {
      if(!Array.isArray(expected)||expected.length!==2)return false;
      const a=finiteNumeric(actual),lo=finiteNumeric(expected[0]),hi=finiteNumeric(expected[1]);
      return a!==null&&lo!==null&&hi!==null&&a>=lo&&a<=hi;
    }
    default: return false;
  }
}

function measureConditions(candidates, conditions) {
  return conditions.map((condition) => {
    const supporting = [];
    const contradicting = [];
    for (const candidate of candidates) {
      const actual = getField(candidate, condition.field);
      if (compare(actual, condition)) supporting.push(candidate.candidate_id);
      else if (actual !== undefined && actual !== null && condition.operator === 'EQ') contradicting.push(candidate.candidate_id);
    }
    const status = supporting.length ? 'CONFIRMED' : contradicting.length ? 'CONTRADICTED' : 'UNKNOWN';
    return Object.freeze({ condition_id: condition.condition_id, class: condition.class, required: condition.required, status, supporting_candidate_ids: Object.freeze(supporting.sort()), contradicting_candidate_ids: Object.freeze(contradicting.sort()) });
  });
}

module.exports = { measureConditions };
