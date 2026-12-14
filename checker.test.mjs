import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCsv, parseCsv, MAX_INPUT_LENGTH } from './checker.mjs';

const valid = (dataRowCount) => ({ valid: true, dataRowCount, errors: [] });

test('ordinary CSV counts data, not header', () => {
  assert.deepEqual(checkCsv('name,age\nAda,30\nLin,40'), valid(2));
});
test('quoted commas, doubled quotes, empty quotes and embedded LF', () => {
  assert.deepEqual(parseCsv('a,b,c\n"x,y","say ""hi""",""\n"two\nlines",z,q'), {
    ok: true, records: [['a', 'b', 'c'], ['x,y', 'say "hi"', ''], ['two\nlines', 'z', 'q']],
  });
});
test('CRLF delimiters and quoted CRLF are distinct', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x\r\ny",z\r\n').records,
    [['a', 'b'], ['x\r\ny', 'z']]);
});
test('initial BOM is optional and removed only at start', () => {
  assert.deepEqual(parseCsv('\uFEFFa\nx\uFEFF').records, [['a'], ['x\uFEFF']]);
  assert.deepEqual(checkCsv('\uFEFFa\nx'), valid(1));
});
test('whitespace in data is preserved', () => {
  assert.deepEqual(parseCsv(' a ,b\n x , y ').records, [[' a ', 'b'], [' x ', ' y ']]);
});
for (const [label, input, code] of [
  ['unclosed quote', 'a\n"x', 'UNCLOSED_QUOTE'],
  ['quote inside unquoted field', 'a\nx"y', 'QUOTE_IN_UNQUOTED_FIELD'],
  ['text after closing quote', 'a\n"x"y', 'AFTER_CLOSING_QUOTE'],
  ['space after closing quote', 'a\n"x" ', 'AFTER_CLOSING_QUOTE'],
  ['space before opening quote', 'a\n "x"', 'QUOTE_IN_UNQUOTED_FIELD'],
  ['bare CR outside quotes', 'a\nx\ry', 'BARE_CR'],
]) {
  test(`parse error: ${label}`, () => {
    assert.deepEqual(checkCsv(input), {
      valid: false, dataRowCount: null, errors: [{ phase: 'parse', code, record: 2 }],
    });
  });
}
test('bare CR within quotes is field content', () => {
  assert.deepEqual(parseCsv('a\n"x\ry"').records, [['a'], ['x\ry']]);
});
test('duplicate headers trim whitespace but are case-sensitive', () => {
  assert.deepEqual(checkCsv(' name ,name,Name\na,b,c'), {
    valid: false, dataRowCount: 1,
    errors: [{ phase: 'validation', code: 'DUPLICATE_HEADER', record: 1, column: 2, firstColumn: 1 }],
  });
  assert.deepEqual(checkCsv('name,Name'), valid(0));
});
test('blank header names fail validation', () => {
  assert.deepEqual(checkCsv('a, ,""').errors, [
    { phase: 'validation', code: 'EMPTY_HEADER', record: 1, column: 2 },
    { phase: 'validation', code: 'EMPTY_HEADER', record: 1, column: 3 },
  ]);
});
test('missing and extra fields include logical record numbers', () => {
  assert.deepEqual(checkCsv('a,b\n"two\nlines",ok\nx\nx,y,z'), {
    valid: false, dataRowCount: 3,
    errors: [
      { phase: 'validation', code: 'FIELD_COUNT', record: 3, expected: 2, actual: 1 },
      { phase: 'validation', code: 'FIELD_COUNT', record: 4, expected: 2, actual: 3 },
    ],
  });
});
test('syntax errors also use logical records after embedded newlines', () => {
  assert.deepEqual(checkCsv('a\n"two\nlines"\n"bad').errors,
    [{ phase: 'parse', code: 'UNCLOSED_QUOTE', record: 3 }]);
});
test('empty and BOM-only input are invalid, not header-only', () => {
  for (const input of ['', '\uFEFF']) {
    assert.deepEqual(checkCsv(input), {
      valid: false, dataRowCount: 0, errors: [{ phase: 'validation', code: 'EMPTY_INPUT' }],
    });
  }
});
test('header-only input is valid with zero data rows', () => {
  for (const input of ['a,b', 'a,b\n', 'a,b\r\n']) assert.deepEqual(checkCsv(input), valid(0));
});
test('one trailing LF or CRLF does not introduce a phantom row', () => {
  for (const ending of ['', '\n', '\r\n']) assert.deepEqual(checkCsv(`a,b\nx,y${ending}`), valid(1));
});
test('blank records are retained as one empty field', () => {
  assert.deepEqual(parseCsv('a\n\nx\n\n').records, [['a'], [''], ['x'], ['']]);
  assert.deepEqual(checkCsv('a\n\n'), valid(1));
  assert.deepEqual(checkCsv('a,b\n\n').errors,
    [{ phase: 'validation', code: 'FIELD_COUNT', record: 2, expected: 2, actual: 1 }]);
  assert.equal(checkCsv('\n').errors[0].code, 'EMPTY_HEADER');
});
test('trailing delimiter is an explicit empty field', () => {
  assert.deepEqual(parseCsv('a,b\nx,').records, [['a', 'b'], ['x', '']]);
  assert.deepEqual(checkCsv('a,b\nx,\n'), valid(1));
});
test('non-string inputs return input errors without coercion', () => {
  for (const input of [null, undefined, 42, {}, [], Buffer.from('a')]) {
    assert.deepEqual(checkCsv(input), {
      valid: false, dataRowCount: null, errors: [{ phase: 'input', code: 'INPUT_TYPE' }],
    });
  }
});
test('size guard accepts exact limit and rejects one code unit over', () => {
  assert.deepEqual(checkCsv('a'.repeat(MAX_INPUT_LENGTH)), valid(0));
  assert.deepEqual(checkCsv('a'.repeat(MAX_INPUT_LENGTH + 1)), {
    valid: false, dataRowCount: null, errors: [{ phase: 'input', code: 'INPUT_TOO_LARGE' }],
  });
  assert.deepEqual(checkCsv('\uFEFF' + 'a'.repeat(MAX_INPUT_LENGTH - 1)), valid(0));
  assert.equal(checkCsv('\uFEFF' + 'a'.repeat(MAX_INPUT_LENGTH)).errors[0].code, 'INPUT_TOO_LARGE');
});
test('size limit measures UTF-16 code units, not Unicode characters', () => {
  assert.deepEqual(checkCsv('😀'.repeat(MAX_INPUT_LENGTH / 2)), valid(0));
  assert.equal(checkCsv('😀'.repeat(MAX_INPUT_LENGTH / 2) + 'a').errors[0].code, 'INPUT_TOO_LARGE');
});
test('repeated calls are deterministic and independent', () => {
  const input = 'a,b\nx';
  const first = checkCsv(input);
  first.errors.length = 0;
  assert.equal(checkCsv(input).errors.length, 1);
  assert.deepEqual(checkCsv(input), checkCsv(input));
});
