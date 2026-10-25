import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import highlightSource from 'vditor/dist/js/highlight.js/highlight.min.js?raw';
import { createCodeHighlighter } from './codeHighlightService';

const cleanups: Array<() => void> = [];

beforeAll(() => { window.eval(highlightSource); });
beforeEach(() => {
	vi.stubGlobal('Highlight', class extends Set<AbstractRange> {
		constructor(...ranges: AbstractRange[]) { super(ranges); }
	});
	vi.stubGlobal('CSS', { highlights: new Map<string, Set<Range>>() });
});
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

const mountCode = (language = 'json', text = '{"name":"任务","count":2,"done":false}') => {
	const root = document.createElement('div');
	root.innerHTML = '<div data-type="code-block"><span data-type="code-block-info"></span><pre class="vditor-ir__marker--pre"><code></code></pre></div>';
	root.querySelector('[data-type="code-block-info"]')!.textContent = language;
	const code = root.querySelector('code')!;
	code.textContent = text;
	document.body.append(root);
	const highlighter = createCodeHighlighter(root);
	cleanups.push(() => highlighter.destroy());
	return { root, code, highlighter };
};
const highlighted = (category: string): string[] =>
	[...(CSS.highlights.get(`jianyue-code-${category}`) ?? [])].map((range) => (range as Range).toString());

describe('codeHighlightService', () => {
	it('JSON 键、字符串、数字与布尔值着色，不修改正文 DOM 或当前选区', () => {
		const { root, code, highlighter } = mountCode();
		const html = root.innerHTML;
		const text = code.firstChild!;
		const selection = window.getSelection()!;
		const range = document.createRange();
		range.setStart(text, 10);
		range.collapse(true);
		selection.removeAllRanges();
		selection.addRange(range);
		highlighter.refresh();
		expect(highlighted('property')).toContain('"name"');
		expect(highlighted('string')).toContain('"任务"');
		expect(highlighted('number')).toEqual(['2']);
		expect(highlighted('keyword')).toContain('false');
		expect(root.innerHTML).toBe(html);
		expect(selection.anchorNode).toBe(text);
		expect(selection.anchorOffset).toBe(10);
	});

	it('内容或语言变化后更新着色，未知语言保持纯文本', () => {
		const { root, code, highlighter } = mountCode();
		highlighter.refresh();
		code.textContent = '{"count":42}';
		highlighter.refresh();
		expect(highlighted('number')).toEqual(['42']);
		expect(highlighted('string')).toEqual([]);
		root.querySelector('[data-type="code-block-info"]')!.textContent = 'unknown-language';
		highlighter.refresh();
		expect(highlighted('number')).toEqual([]);
		expect(code.textContent).toBe('{"count":42}');
	});

	it('JavaScript 别名与多文本节点保持准确范围', () => {
		const { code, highlighter } = mountCode('js', 'const answer = 42; // comment');
		code.replaceChildren(document.createTextNode('const ans'), document.createTextNode('wer = 42; // comment'));
		highlighter.refresh();
		expect(highlighted('keyword')).toContain('const');
		expect(highlighted('number')).toEqual(['42']);
		expect(highlighted('comment')).toEqual(['// comment']);
	});

	it('多个编辑器的高亮独立清理，不删除其他窗口或功能的范围', () => {
		const first = mountCode('json', '{"count":1}');
		const second = mountCode('json', '{"count":2}');
		CSS.highlights.set('unrelated', new Highlight());
		first.highlighter.refresh();
		second.highlighter.refresh();
		expect(highlighted('number')).toEqual(['1', '2']);
		first.highlighter.destroy();
		expect(highlighted('number')).toEqual(['2']);
		second.highlighter.destroy();
		expect(CSS.highlights.has('jianyue-code-number')).toBe(false);
		expect(CSS.highlights.has('unrelated')).toBe(true);
	});

	it('缺少着色 API 时降级为纯文本而不影响编辑', () => {
		vi.stubGlobal('Highlight', undefined);
		const { code, highlighter } = mountCode();
		expect(() => highlighter.refresh()).not.toThrow();
		expect(code.textContent).toBe('{"name":"任务","count":2,"done":false}');
	});
});
