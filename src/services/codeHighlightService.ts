export interface CodeHighlighter {
	refresh(): void;
	destroy(): void;
}

type TokenKind = 'property' | 'string' | 'number' | 'keyword' | 'comment' | 'function' | 'type' | 'variable' | 'punctuation';
type TokenRanges = Map<TokenKind, Range[]>;
interface SyntaxRuntime {
	getLanguage(language: string): unknown;
	highlight(code: string, options: { language: string; ignoreIllegals: boolean }): { value: string };
}
const owners = new Map<symbol, TokenRanges>();
const kinds: TokenKind[] = ['property', 'string', 'number', 'keyword', 'comment', 'function', 'type', 'variable', 'punctuation'];
const tokenKinds: Record<string, TokenKind> = {
	attr: 'property', attribute: 'property', property: 'property', selector_attr: 'property',
	string: 'string', regexp: 'string', char: 'string', selector_class: 'string',
	number: 'number', literal: 'keyword', keyword: 'keyword', built_in: 'type', type: 'type',
	comment: 'comment', doctag: 'comment', title: 'function', function: 'function',
	variable: 'variable', params: 'variable', symbol: 'variable', meta: 'variable',
	punctuation: 'punctuation', operator: 'punctuation', tag: 'keyword', name: 'keyword',
};

const syncRanges = (): void => {
	for (const kind of kinds) {
		const ranges = [...owners.values()].flatMap((owner) => owner.get(kind) ?? []);
		const name = `jianyue-code-${kind}`;
		if (ranges.length) CSS.highlights.set(name, new Highlight(...ranges));
		else CSS.highlights.delete(name);
	}
};

const kindOf = (node: Node, boundary: Node): TokenKind | undefined => {
	let element = node.parentElement;
	while (element && element !== boundary) {
		for (const name of element.classList) {
			const kind = tokenKinds[name.replace(/^hljs-/, '')];
			if (kind) return kind;
		}
		element = element.parentElement;
	}
	return undefined;
};

const addCodeRanges = (code: HTMLElement, html: string, ranges: TokenRanges): void => {
	const document = code.ownerDocument;
	const nodes: Array<{ node: Text; start: number; end: number }> = [];
	const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
	let offset = 0;
	while (walker.nextNode()) {
		const node = walker.currentNode as Text;
		nodes.push({ node, start: offset, end: offset + node.length });
		offset += node.length;
	}
	const tokens = document.createElement('template');
	tokens.innerHTML = html;
	// Token HTML is parsed off-document; the editable DOM and selection are never rewritten.
	const tokenWalker = document.createTreeWalker(tokens.content, NodeFilter.SHOW_TEXT);
	offset = 0;
	while (tokenWalker.nextNode()) {
		const node = tokenWalker.currentNode;
		const end = offset + (node.textContent?.length ?? 0);
		const kind = kindOf(node, tokens.content);
		if (kind && end > offset) {
			const startNode = nodes.find((item) => item.end > offset);
			const endNode = nodes.find((item) => item.end >= end);
			if (startNode && endNode) {
				const range = document.createRange();
				range.setStart(startNode.node, offset - startNode.start);
				range.setEnd(endNode.node, end - endNode.start);
				const bucket = ranges.get(kind) ?? [];
				bucket.push(range);
				ranges.set(kind, bucket);
			}
		}
		offset = end;
	}
};

export const createCodeHighlighter = (root: HTMLElement): CodeHighlighter => {
	const supported = typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight !== 'undefined';
	const owner = Symbol();
	let disposed = false;
	return {
		refresh() {
			if (!supported || disposed) return;
			const runtime = (window as Window & { hljs?: SyntaxRuntime }).hljs;
			const ranges: TokenRanges = new Map();
			if (runtime) {
				for (const code of root.querySelectorAll<HTMLElement>('.vditor-ir__marker--pre > code')) {
					const info = code.closest('[data-type="code-block"]')?.querySelector('[data-type="code-block-info"]');
					const language = (info?.textContent ?? code.className.replace('language-', '')).replace(/\u200b/g, '').trim().split(/\s+/)[0]?.toLowerCase();
					const text = code.textContent ?? '';
					if (!language || !runtime.getLanguage(language) || text.length > 50_000) continue;
					try {
						addCodeRanges(code, runtime.highlight(text, { language, ignoreIllegals: true }).value, ranges);
					} catch {
						// Incomplete or unsupported code must not interrupt editing or saving.
					}
				}
			}
			owners.set(owner, ranges);
			syncRanges();
		},
		destroy() {
			if (disposed) return;
			disposed = true;
			if (supported && owners.delete(owner)) syncRanges();
		},
	};
};
