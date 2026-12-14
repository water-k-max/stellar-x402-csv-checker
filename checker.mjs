// Dependency-free, in-memory CSV foundation. No I/O or network access.
export const MAX_INPUT_LENGTH = 100_000; // UTF-16 code units, including any BOM.

// Dialect: comma delimiter, double-quoted fields, doubled quote escapes,
// LF/CRLF record endings, optional initial BOM. Bare CR is rejected outside
// quotes. Quoted line endings are preserved. Whitespace is never trimmed by
// the parser. Blank records are one empty field; one final ending adds no row.
export function parseCsv(input) {
  const fail = (phase, code, details = {}) => ({
    ok: false, error: { phase, code, ...details },
  });
  if (typeof input !== 'string') return fail('input', 'INPUT_TYPE');
  if (input.length > MAX_INPUT_LENGTH) return fail('input', 'INPUT_TOO_LARGE');
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  if (text.length === 0) return { ok: true, records: [] };

  const records = [];
  let row = [];
  let field = '';
  let state = 'start'; // start | unquoted | quoted | closed
  let endedRecord = false;
  const syntaxError = (code) => fail('parse', code, { record: records.length + 1 });
  const finishField = () => {
    row.push(field);
    field = '';
    state = 'start';
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    endedRecord = false;
    if (state === 'quoted') {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          state = 'closed';
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === ',') {
      finishField();
    } else if (char === '\n' || char === '\r') {
      if (char === '\r') {
        if (text[i + 1] !== '\n') return syntaxError('BARE_CR');
        i += 1;
      }
      finishField();
      records.push(row);
      row = [];
      endedRecord = true;
    } else if (state === 'closed') {
      return syntaxError('AFTER_CLOSING_QUOTE');
    } else if (char === '"') {
      if (state !== 'start') return syntaxError('QUOTE_IN_UNQUOTED_FIELD');
      state = 'quoted';
    } else {
      field += char;
      state = 'unquoted';
    }
  }
  if (state === 'quoted') return syntaxError('UNCLOSED_QUOTE');
  if (!endedRecord) {
    finishField();
    records.push(row);
  }
  return { ok: true, records };
}

// Validation is separate from parsing: header names must be nonempty after
// trim(), and duplicates use trimmed, case-sensitive equality. Cell values
// have no business rules. Logical record 1 is the header, even if multiline.
// Empty input is invalid; a nonempty, valid header with no data rows is valid.
// On input/parse failure dataRowCount is null (no trustworthy complete count).
export function checkCsv(input) {
  const parsed = parseCsv(input);
  if (!parsed.ok) return { valid: false, dataRowCount: null, errors: [parsed.error] };
  const [header, ...rows] = parsed.records;
  if (!header) {
    return {
      valid: false, dataRowCount: 0,
      errors: [{ phase: 'validation', code: 'EMPTY_INPUT' }],
    };
  }
  const errors = [];
  const seen = new Map();
  header.forEach((name, index) => {
    const normalized = name.trim();
    const column = index + 1;
    if (normalized === '') {
      errors.push({ phase: 'validation', code: 'EMPTY_HEADER', record: 1, column });
    } else if (seen.has(normalized)) {
      errors.push({
        phase: 'validation', code: 'DUPLICATE_HEADER', record: 1,
        column, firstColumn: seen.get(normalized),
      });
    } else {
      seen.set(normalized, column);
    }
  });
  rows.forEach((row, index) => {
    if (row.length !== header.length) {
      errors.push({
        phase: 'validation', code: 'FIELD_COUNT', record: index + 2,
        expected: header.length, actual: row.length,
      });
    }
  });
  return { valid: errors.length === 0, dataRowCount: rows.length, errors };
}
