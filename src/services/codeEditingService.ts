export interface CodeNewlineEdit {
	start: number;
	end: number;
	text: string;
	caret: number;
}

const isStructural = (text: string, offset: number, language: string): boolean => {
	const json = ['json', 'jsonc'].includes(language);
	const script = ['js', 'javascript', 'ts', 'typescript'].includes(language);
	if (!json && !script) return false;
	let quote = '';
	let comment: 'line' | 'block' | '' = '';
	for (let i = 0; i < offset; i += 1) {
		const char = text[i];
		const next = text[i + 1];
		if (comment === 'line') {
			if (char === '\n') comment = '';
		} else if (comment === 'block') {
			if (char === '*' && next === '/') { comment = ''; i += 1; }
		} else if (quote) {
			if (char === '\\') i += 1;
			else if (char === quote) quote = '';
		} else if (char === '"' || (script && (char === "'" || char === '`'))) {
			quote = char;
		} else if (char === '/' && next === '/') {
			comment = 'line'; i += 1;
		} else if (char === '/' && next === '*') {
			comment = 'block'; i += 1;
		} else if (char === '/' && script) {
			// A slash may begin a regular expression. Without a parser, prefer no extra indent.
			return false;
		}
	}
	return !quote && !comment;
};

export const getCodeNewlineEdit = (
	text: string, start: number, end: number, language: string, shift = false,
): CodeNewlineEdit | null => {
	if (start < 0 || end < start || end > text.length || text.slice(start, end).includes('\n')) return null;
	const before = text.slice(0, start);
	const line = before.slice(before.lastIndexOf('\n') + 1);
	const indent = shift ? '' : line.match(/^[\t ]*/)?.[0] ?? '';
	const trimmed = before.trimEnd();
	const opener = trimmed.at(-1);
	const structured = !shift && line.trimEnd().length > 0 && (opener === '{' || opener === '[')
		&& isStructural(text, trimmed.length - 1, language.toLowerCase());
	const innerIndent = indent + (structured ? '  ' : '');
	let insertion = '\n' + innerIndent;
	let replaceEnd = end;
	if (structured) {
		const after = text.slice(end);
		const gap = after.match(/^[\t ]*/)?.[0] ?? '';
		const closer = opener === '{' ? '}' : ']';
		if (after[gap.length] === closer) {
			insertion += '\n' + indent;
			replaceEnd += gap.length;
		}
	}
	return { start, end: replaceEnd, text: insertion, caret: start + 1 + innerIndent.length };
};
