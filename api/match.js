/*
 * Loosely match an answer string returned by the model to one of the option
 * texts shown on the page. Pure module, unit-tested in Node.
 *
 * Matching is deliberately conservative: if two options match equally well the
 * result is reported as ambiguous and the caller must not highlight anything.
 */

const MARKER_RE = /^(?:[a-zа-яё0-9]{1,2}[).:]|[-–—•*])\s+/i;

/** Canonical form used for all comparisons. */
export function normalizeText(value) {
  if (value == null) return '';
  return String(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/[«»"'`„“”‘’]/g, '')
    .replace(/[–—−]/g, '-')
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(MARKER_RE, '')
    .replace(/^[\s\-•*]+/, '')
    .replace(/[\s.,;:!?)\]}+]+$/g, '')
    .trim();
}

function tokens(value) {
  return value.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0);
}

function isSubset(needle, haystack) {
  const pool = new Set(tokens(haystack));
  const parts = tokens(needle);
  if (!parts.length) return false;
  return parts.every((part) => pool.has(part));
}

/**
 * @param {string} answer raw answer text from the model
 * @param {string[]} optionTexts option texts in page order
 * @returns {{index:number, method:string} | {ambiguous:true, candidates:number[]} | {index:null, method:'no_match'}}
 */
export function resolveAnswer(answer, optionTexts) {
  const list = Array.isArray(optionTexts) ? optionTexts.map(normalizeText) : [];
  const wanted = normalizeText(answer);
  if (!wanted || !list.length) return { index: null, method: 'no_match' };

  const exact = [];
  list.forEach((text, index) => {
    if (text === wanted) exact.push(index);
  });
  if (exact.length === 1) return { index: exact[0], method: 'exact' };
  if (exact.length > 1) return { ambiguous: true, candidates: exact };

  // One option fully contains the other (models sometimes drop the trailing
  // clarifier or repeat the option number).
  const contained = [];
  list.forEach((text, index) => {
    if (text.length < 3 || wanted.length < 3) return;
    if (text.includes(wanted) || wanted.includes(text)) contained.push(index);
  });
  if (contained.length === 1) return { index: contained[0], method: 'substring' };
  if (contained.length > 1) {
    // Prefer an option contained in the answer when it is strictly longer than
    // every other candidate (e.g. "A. Париж" vs "Париж" style prefixes).
    const longest = contained.reduce((best, index) => (list[index].length > list[best].length ? index : best), contained[0]);
    const rivals = contained.filter((index) => index !== longest && list[index].length >= list[longest].length);
    if (!rivals.length) return { index: longest, method: 'substring' };
    return { ambiguous: true, candidates: contained };
  }

  const tokenMatches = [];
  list.forEach((text, index) => {
    if (text.length < 3 || wanted.length < 3) return;
    if (isSubset(wanted, text) || isSubset(text, wanted)) tokenMatches.push(index);
  });
  if (tokenMatches.length === 1) return { index: tokenMatches[0], method: 'tokens' };
  if (tokenMatches.length > 1) return { ambiguous: true, candidates: tokenMatches };

  return { index: null, method: 'no_match' };
}
