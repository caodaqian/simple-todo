import { describe, expect, it } from 'vitest';
import { getCodeNewlineEdit } from './codeEditingService';

const applyEnter = (marked: string, language = 'json', shift = false): string | null => {
	const start = marked.indexOf('|');
	const selectionEnd = marked.indexOf('|', start + 1);
	const text = marked.replaceAll('|', '');
	const edit = getCodeNewlineEdit(text, start, selectionEnd < 0 ? start : selectionEnd - 1, language, shift);
	if (!edit) return null;
	const next = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	return next.slice(0, edit.caret) + '|' + next.slice(edit.caret);
};

describe('getCodeNewlineEdit', () => {
	it.each([
		['  "a": 1,|', '  "a": 1,\n  |'],
		['\t  "a": 1,|', '\t  "a": 1,\n\t  |'],
		['  |', '  \n  |'],
		['{\n  |', '{\n  \n  |'],
		['  {\n    |\n  }', '  {\n    \n    |\n  }'],
		['    one\n  two|three', '    one\n  two\n  |three'],
		['  "message": "very long text"|', '  "message": "very long text"\n  |'],
		['  a|selected|b', '  a\n  |b'],
		['  { | }', '  { \n    |\n  }'],
		['  {|}', '  {\n    |\n  }'],
		['  [|]', '  [\n    |\n  ]'],
		['\t{|}', '\t{\n\t  |\n\t}'],
		['  "data": {|', '  "data": {\n    |'],
		['  "items": [|', '  "items": [\n    |'],
		['  "open { |end"', '  "open { \n  |end"'],
		['  "escaped \\" { |end"', '  "escaped \\" { \n  |end"'],
	])('preserves indentation and selection for %s', (input, expected) => {
		expect(applyEnter(input)).toBe(expected);
	});

	it.each([
		['  if (ok) {|}', '  if (ok) {\n    |\n  }'],
		['  // { |', '  // { \n  |'],
		['  /* { | */', '  /* { \n  | */'],
		['  const s = "{ |";', '  const s = "{ \n  |";'],
		["  const s = '{ |';", "  const s = '{ \n  |';"],
		['  const s = `{ |}`;', '  const s = `{ \n  |}`;'],
		['  const re = /{ |}/;', '  const re = /{ \n  |}/;'],
		['  if (ok) /{ |}/.test(x)', '  if (ok) /{ \n  |}/.test(x)'],
	])('ignores non-structural JavaScript brackets in %s', (input, expected) => {
		expect(applyEnter(input, 'js')).toBe(expected);
	});

	it('falls back to indentation only for unknown language', () => {
		expect(applyEnter('  {|}', 'unknown')).toBe('  {\n  |}');
	});

	it('Shift+Enter inserts only a newline', () => {
		expect(applyEnter('  {|}', 'json', true)).toBe('  {\n|}');
	});

	it('leaves multiline selection to the editor', () => {
		expect(applyEnter('  one|\n  two|')).toBeNull();
	});

	it('rejects invalid selection offsets', () => {
		expect(getCodeNewlineEdit('code', -1, 0, 'json')).toBeNull();
		expect(getCodeNewlineEdit('code', 3, 2, 'json')).toBeNull();
		expect(getCodeNewlineEdit('code', 0, 5, 'json')).toBeNull();
	});
});
