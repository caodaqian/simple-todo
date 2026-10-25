<script setup lang="ts">
import { Bold, Code, CodeXml, Heading, Italic, Link, List, ListOrdered, Quote, Redo2, Undo2 } from 'lucide-vue-next';
import { createVNode, nextTick, onBeforeUnmount, onMounted, ref, render, watch, type Component } from 'vue';
import type Vditor from 'vditor';
import { getCodeNewlineEdit } from '../services/codeEditingService';
import { buildMarkdownLink, isSingleHttpUrl } from '../services/linkPasteService';
import { loadCodeHighlightRuntime, loadMarkdownEditorRuntime } from '../services/markdownEditorRuntime';
import { createCodeHighlighter, type CodeHighlighter } from '../services/codeHighlightService';

const props = defineProps<{ modelValue: string }>();
const emit = defineEmits<{
	(event: 'update:modelValue', value: string): void;
}>();

const host = ref<HTMLElement | null>(null);
const ready = ref(false);
const loadError = ref('');
let publishedValue = props.modelValue;
let renderedValue = '';
let renderedSource = props.modelValue;
let instance: Vditor | null = null;
let composing = false;
let disposed = false;
let themeObserver: MutationObserver | null = null;
let codeObserver: MutationObserver | null = null;
let codeHighlighter: CodeHighlighter | null = null;
let highlightTimer: ReturnType<typeof setTimeout> | null = null;
let highlightLoading = false;

const scheduleCodeHighlight = (): void => {
	if (disposed || composing || !ready.value) return;
	if (!codeHighlighter) {
		if (highlightLoading || !host.value?.querySelector('.vditor-ir__marker--pre > code')) return;
		highlightLoading = true;
		void loadCodeHighlightRuntime().then(() => {
			if (disposed || !host.value) return;
			codeHighlighter = createCodeHighlighter(host.value);
			scheduleCodeHighlight();
		}).catch(() => {
			// Highlighting is optional; offline/resource failures must not block editing.
		}).finally(() => { highlightLoading = false; });
		return;
	}
	if (highlightTimer) clearTimeout(highlightTimer);
	highlightTimer = setTimeout(() => {
		highlightTimer = null;
		if (!disposed && !composing) codeHighlighter?.refresh();
	}, 80);
};

interface PendingLink {
	url: string;
	start: number;
	end: number;
	snapshot: string;
}

const pendingLink = ref<PendingLink | null>(null);
const linkMenuRef = ref<HTMLElement | null>(null);
const linkMenuEditing = ref(false);
const linkTitleLoading = ref(false);
const linkLabelDraft = ref('');
let titleRequestId = 0;

const closeLinkMenu = (): void => {
	pendingLink.value = null;
	linkMenuEditing.value = false;
	linkTitleLoading.value = false;
	titleRequestId += 1;
	document.removeEventListener('pointerdown', handleOutsidePointer);
	document.removeEventListener('keydown', handleMenuKeydown);
};

const handleOutsidePointer = (event: PointerEvent): void => {
	if (!(event.target instanceof Node) || !linkMenuRef.value?.contains(event.target)) closeLinkMenu();
};

const handleMenuKeydown = (event: KeyboardEvent): void => {
	if (event.key !== 'Escape') return;
	event.preventDefault();
	closeLinkMenu();
	focus();
};

const beginEditLink = (): void => {
	linkMenuEditing.value = true;
	void nextTick(() => linkMenuRef.value?.querySelector('input')?.focus());
};

const openLinkMenu = (pending: PendingLink): void => {
	pendingLink.value = pending;
	linkLabelDraft.value = pending.url;
	linkTitleLoading.value = true;
	document.addEventListener('pointerdown', handleOutsidePointer);
	document.addEventListener('keydown', handleMenuKeydown);
	const requestId = ++titleRequestId;
	const request = window.services?.fetchPageTitle?.(pending.url) ?? Promise.resolve(null);
	void request.then((title) => {
		if (requestId !== titleRequestId || !pendingLink.value) return;
		if (title && linkLabelDraft.value === pending.url) linkLabelDraft.value = title;
		else if (!title && linkLabelDraft.value === pending.url) beginEditLink();
	}).catch(() => {
		if (requestId === titleRequestId && pendingLink.value && linkLabelDraft.value === pending.url) beginEditLink();
	}).finally(() => {
		if (requestId === titleRequestId) linkTitleLoading.value = false;
	});
};

const publish = (value: string): void => {
	if (pendingLink.value && value !== pendingLink.value.snapshot) closeLinkMenu();
	if (value === publishedValue) return;
	publishedValue = value;
	emit('update:modelValue', value);
};

const flush = (): boolean => {
	if (composing) return false;
	if (ready.value && instance) {
		const value = instance.getValue();
		if (value !== renderedValue) {
			renderedValue = value;
			renderedSource = value;
			publish(value);
		}
	}
	return true;
};

const focus = (): void => {
	if (ready.value) instance?.focus();
};

const handleInput = (): void => { flush(); };

const setCodeCaret = (code: HTMLElement, offset: number): void => {
	const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) {
		const node = walker.currentNode as Text;
		if (offset <= node.length) {
			const range = document.createRange();
			range.setStart(node, offset);
			range.collapse(true);
			const selection = window.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			return;
		}
		offset -= node.length;
	}
};

const handleCodeKeydown = (event: KeyboardEvent): void => {
	if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || composing
		|| event.ctrlKey || event.metaKey || event.altKey || !ready.value) return;
	const selection = window.getSelection();
	if (!selection?.rangeCount) return;
	const range = selection.getRangeAt(0);
	const startElement = range.startContainer.nodeType === Node.ELEMENT_NODE
		? range.startContainer as Element : range.startContainer.parentElement;
	const code = startElement?.closest<HTMLElement>('.vditor-ir__marker--pre > code');
	if (!code || !host.value?.contains(code) || !code.contains(range.endContainer)) return;
	const prefix = document.createRange();
	prefix.selectNodeContents(code);
	prefix.setEnd(range.startContainer, range.startOffset);
	const start = prefix.toString().length;
	prefix.setEnd(range.endContainer, range.endOffset);
	const end = prefix.toString().length;
	const language = code.closest('[data-type="code-block"]')?.querySelector('[data-type="code-block-info"]')?.textContent
		?.replace(/\u200b/g, '').trim().split(/\s+/)[0] ?? '';
	const edit = getCodeNewlineEdit((code.textContent ?? '').replace(/\u00a0/g, ' '), start, end, language, event.shiftKey);
	if (!edit) return;
	event.preventDefault();
	event.stopPropagation();
	setCodeCaret(code, edit.end);
	const endRange = selection.getRangeAt(0);
	const replacement = range.cloneRange();
	replacement.setEnd(endRange.endContainer, endRange.endOffset);
	selection.removeAllRanges();
	selection.addRange(replacement);
	replacement.deleteContents();
	const container = document.createElement('div');
	// Vditor's serializer trims ASCII spaces on otherwise empty code lines;
	// its native NBSP-to-space normalization preserves this editing indentation in Markdown.
	container.textContent = edit.text.replace(/ /g, '\u00a0');
	instance?.insertValue(container.innerHTML, false);
	setCodeCaret(code, edit.caret);
	// insertValue marks the next native input as handled; render explicitly through its public API.
	instance?.insertValue('', true);
	const updatedCode = host.value.querySelector<HTMLElement>('.vditor-ir__marker--pre > code');
	if (updatedCode === code) setCodeCaret(code, edit.caret);
	flush();
	scheduleCodeHighlight();
};
const handleCompositionEnd = (): void => {
	composing = false;
	flush();
	scheduleCodeHighlight();
};

const handlePaste = (event: ClipboardEvent): void => {
	const target = event.target;
	const richInput = host.value?.querySelector('.vditor-ir [contenteditable="true"]');
	if (!(target instanceof Node) || !richInput?.contains(target)) return;
	const url = isSingleHttpUrl(event.clipboardData?.getData('text/plain') ?? '');
	if (!url || composing || !ready.value || !instance) return;
	event.preventDefault();
	event.stopPropagation();
	closeLinkMenu();
	flush();
	const before = instance.getValue();
	const inserted = buildMarkdownLink(url, url);
	instance.insertMD(inserted);
	const value = instance.getValue();
	let prefix = 0;
	while (prefix < before.length && before[prefix] === value[prefix]) prefix += 1;
	const start = value.lastIndexOf(inserted, prefix);
	flush();
	if (start >= 0) openLinkMenu({ url, start, end: start + inserted.length, snapshot: value });
};

const confirmLink = (label: string): void => {
	const pending = pendingLink.value;
	if (!pending || !instance) return;
	const current = instance.getValue();
	if (current !== pending.snapshot) {
		closeLinkMenu();
		return;
	}
	const replacement = buildMarkdownLink(label.trim() || pending.url, pending.url);
	const value = current.slice(0, pending.start) + replacement + current.slice(pending.end);
	closeLinkMenu();
	instance.setValue(value);
	renderedValue = instance.getValue();
	renderedSource = renderedValue;
	publish(renderedValue);
	void nextTick(focus);
};

const handleLinkClick = (event: MouseEvent): void => {
	if (!event.ctrlKey && !event.metaKey) return;
	const target = event.target;
	const link = target instanceof Element ? target.closest('[data-type="a"], a') : null;
	if (!link) return;
	event.preventDefault();
	event.stopPropagation();
	const url = isSingleHttpUrl(link.getAttribute('href') ?? link.querySelector('.vditor-ir__marker--link')?.textContent ?? '');
	if (!url) return;
	if (window.utools?.shellOpenExternal) window.utools.shellOpenExternal(url);
	else window.open(url, '_blank', 'noopener,noreferrer');
};

const iconHtml = (icon: Component): string => {
	const container = document.createElement('div');
	render(createVNode(icon, { size: 16, 'stroke-width': 1.75 }), container);
	const html = container.innerHTML;
	render(null, container);
	return html;
};

const syncTheme = (): void => {
	if (ready.value) instance?.setTheme(document.documentElement.dataset.theme === 'mocha' ? 'dark' : 'classic');
};

watch(() => props.modelValue, (value) => {
	if (value === publishedValue || composing) return;
	closeLinkMenu();
	publishedValue = value;
	renderedSource = value;
	if (ready.value && instance) {
		instance.setValue(value, true);
		renderedValue = instance.getValue();
	}
});

onMounted(async () => {
	try {
		const Editor = await loadMarkdownEditorRuntime();
		if (disposed || !host.value) return;
		const controls: Array<{ name: string; icon: Component }> = [
			{ name: 'headings', icon: Heading }, { name: 'bold', icon: Bold }, { name: 'italic', icon: Italic },
			{ name: 'list', icon: List }, { name: 'ordered-list', icon: ListOrdered }, { name: 'quote', icon: Quote },
			{ name: 'inline-code', icon: Code }, { name: 'code', icon: CodeXml }, { name: 'link', icon: Link },
			{ name: 'undo', icon: Undo2 }, { name: 'redo', icon: Redo2 },
		];
		instance = new Editor(host.value, {
			mode: 'ir',
			value: publishedValue,
			i18n: window.VditorI18n,
			cdn: `${import.meta.env.BASE_URL}vditor`,
			cache: { enable: false },
			minHeight: 240,
			height: 'auto',
			placeholder: '添加描述…',
			tab: '  ',
			toolbar: controls.map(({ name, icon }) => ({ name, icon: iconHtml(icon) })),
			toolbarConfig: { pin: false },
			counter: { enable: false },
			resize: { enable: false },
			preview: {
				theme: { current: '', path: '' },
				hljs: { enable: false },
				markdown: { sanitize: true, codeBlockPreview: false, mathBlockPreview: false, inlineMath: false },
			},
			input: () => { if (!disposed && ready.value) flush(); },
			after: () => {
				if (!instance) return;
				if (disposed) { instance.destroy(); return; }
				if (publishedValue !== renderedSource) instance.setValue(publishedValue, true);
				renderedSource = publishedValue;
				renderedValue = instance.getValue();
				ready.value = true;
				const input = host.value?.querySelector<HTMLElement>('.vditor-ir [contenteditable="true"]');
				input?.setAttribute('role', 'textbox');
				input?.setAttribute('aria-label', '任务描述');
				input?.setAttribute('aria-multiline', 'true');
				input?.addEventListener('click', handleLinkClick, true);
				input?.addEventListener('keydown', handleCodeKeydown, true);
				if (input) {
					codeObserver = new MutationObserver(scheduleCodeHighlight);
					codeObserver.observe(input, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['class'] });
				}
				scheduleCodeHighlight();
				syncTheme();
			},
		});
		themeObserver = new MutationObserver(syncTheme);
		themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
	} catch (error) {
		if (disposed) return;
		loadError.value = error instanceof Error ? error.message : '编辑器加载失败';
	}
});

onBeforeUnmount(() => {
	flush();
	disposed = true;
	closeLinkMenu();
	themeObserver?.disconnect();
	codeObserver?.disconnect();
	if (highlightTimer) clearTimeout(highlightTimer);
	codeHighlighter?.destroy();
	host.value?.querySelector<HTMLElement>('.vditor-ir [contenteditable="true"]')?.removeEventListener('click', handleLinkClick, true);
	host.value?.querySelector<HTMLElement>('.vditor-ir [contenteditable="true"]')?.removeEventListener('keydown', handleCodeKeydown, true);
	if (ready.value && instance) {
		clearTimeout(instance.vditor.ir?.processTimeoutId);
		clearTimeout(instance.vditor.ir?.hlToolbarTimeoutId);
		instance.destroy();
	}
});

defineExpose({ flush, focus });
</script>

<template>
	<div class="markdown-editor" @compositionstart="composing = true" @compositionend="handleCompositionEnd"
		@paste.capture="handlePaste">
		<p v-if="loadError" class="markdown-editor__error" role="alert">描述编辑器加载失败，原内容未改动。请重新打开任务后重试。</p>
		<div ref="host" class="markdown-editor__surface" @input="handleInput" />
		<p v-if="!ready && !loadError" class="markdown-editor__loading" role="status">加载中…</p>
		<div v-if="pendingLink" ref="linkMenuRef" class="link-paste-menu" role="dialog" aria-label="插入 Markdown 链接">
			<div class="link-paste-menu__heading">检测到链接</div>
			<div class="link-paste-menu__url" :title="pendingLink.url">{{ pendingLink.url }}</div>
			<p v-if="linkTitleLoading" class="link-paste-menu__status">正在获取网页标题…</p>
			<template v-if="linkMenuEditing">
				<label class="sr-only" for="link-label-input">链接文本</label>
				<input id="link-label-input" v-model="linkLabelDraft" class="link-paste-menu__input" placeholder="链接文本"
					@keydown.enter.prevent="confirmLink(linkLabelDraft)" />
				<div class="link-paste-menu__actions">
					<button type="button" class="btn btn-primary" @click="confirmLink(linkLabelDraft)">插入</button>
					<button type="button" class="btn btn-ghost" @click="closeLinkMenu(); focus()">取消</button>
				</div>
			</template>
			<div v-else class="link-paste-menu__actions">
				<button type="button" class="btn btn-primary" @click="confirmLink(pendingLink.url)">直接插入</button>
				<button type="button" class="btn btn-ghost" @click="beginEditLink">编辑链接文本</button>
				<button type="button" class="btn btn-ghost" @click="closeLinkMenu(); focus()">取消</button>
			</div>
		</div>
	</div>
</template>

<style scoped>
.markdown-editor {
	position: relative;
	min-width: 0;
	border: 1px solid var(--color-border-default);
	border-radius: 6px;
	background: var(--color-bg-input);
	color: var(--color-text-primary);
	font-size: var(--text-sm);
}
.markdown-editor:focus-within { border-color: var(--color-accent); }
.markdown-editor__error, .markdown-editor__loading { margin: 0; padding: 10px 14px; color: var(--color-text-secondary); font-size: var(--text-xs); }
.markdown-editor__surface {
	--border-color: var(--color-border-default);
	--second-color: var(--color-text-muted);
	--panel-background-color: var(--color-bg-elevated);
	--panel-shadow: var(--shadow-md);
	--toolbar-background-color: var(--color-bg-input);
	--toolbar-icon-color: var(--color-text-secondary);
	--toolbar-icon-hover-color: var(--color-accent);
	--toolbar-height: 28px;
	--textarea-background-color: var(--color-bg-input);
	--textarea-text-color: var(--color-text-primary);
	--heading-border-color: var(--color-border-subtle);
	--blockquote-color: var(--color-text-secondary);
	--blockquote-border-color: var(--color-accent);
	--blockquote-text-color: var(--color-text-secondary);
	--ir-heading-color: var(--color-text-muted);
	--ir-title-color: var(--color-text-muted);
	--ir-bi-color: var(--color-text-muted);
	--ir-link-color: var(--color-accent);
	--ir-bracket-color: var(--color-text-muted);
	--ir-paren-color: var(--color-text-muted);
	border: 0;
	border-radius: 6px;
	background: transparent;
	color: inherit;
	font-family: inherit;
}
.markdown-editor :deep(.vditor-toolbar) { display: flex; align-items: center; flex-wrap: wrap; gap: 2px; box-sizing: border-box; min-height: 40px; padding: 5px 8px; border: 0; border-bottom: 1px solid var(--color-border-default); border-radius: 6px 6px 0 0; background: var(--color-bg-input); }
.markdown-editor :deep(.vditor-toolbar__item) { flex: 0 0 auto; float: none; padding: 0; }
.markdown-editor :deep(.vditor-toolbar__item:nth-child(3)),
.markdown-editor :deep(.vditor-toolbar__item:nth-child(6)),
.markdown-editor :deep(.vditor-toolbar__item:nth-child(9)) { margin-right: 6px; }
.markdown-editor :deep(.vditor-toolbar__item:nth-child(3)::after),
.markdown-editor :deep(.vditor-toolbar__item:nth-child(6)::after),
.markdown-editor :deep(.vditor-toolbar__item:nth-child(9)::after) { position: absolute; top: 6px; right: -4px; bottom: 6px; width: 1px; background: var(--color-border-default); content: ''; }
.markdown-editor :deep(.vditor-toolbar__item > button) { display: flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 6px; border-radius: 4px; color: var(--color-text-secondary); }
.markdown-editor :deep(.vditor-toolbar__item > button:hover:not(.vditor-menu--disabled)) { background: var(--color-bg-hover); color: var(--color-text-primary); }
.markdown-editor :deep(.vditor-toolbar__item > button:focus-visible) { outline: 2px solid var(--color-accent); outline-offset: 1px; }
.markdown-editor :deep(.vditor-toolbar svg.lucide) { display: block; width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.75; }
.markdown-editor :deep(.vditor-toolbar__item > button.vditor-menu--current) { color: var(--color-accent); background: var(--color-accent-soft); }
.markdown-editor :deep(.vditor-content) { min-width: 0; background: transparent; }
.markdown-editor :deep(.vditor-ir) { min-width: 0; max-height: min(48vh, 520px); overflow: auto; }
.markdown-editor :deep(.vditor-ir .vditor-reset) { min-height: 240px; padding: 12px 14px !important; color: var(--color-text-primary); background: transparent; font-family: inherit; font-size: var(--text-sm); line-height: 1.7; overflow-wrap: anywhere; letter-spacing: 0; }
.markdown-editor :deep(.vditor-ir__marker--pre) { min-width: 0; max-width: 100%; }
.markdown-editor :deep(.vditor-ir__marker--pre > code) { box-sizing: border-box; max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; word-break: normal; tab-size: 2; }
.markdown-editor :deep(.vditor-reset h1) { font-size: 1.4em; }
.markdown-editor :deep(.vditor-reset h2) { font-size: 1.25em; }
.markdown-editor :deep(.vditor-reset h3) { font-size: 1.1em; }
.markdown-editor :deep(.vditor-reset p) { margin: 0.4em 0; }
.markdown-editor :deep(.vditor-reset blockquote) { border-left-color: var(--color-accent); color: var(--color-text-secondary); }
.markdown-editor :deep(.vditor-reset code) { font-family: var(--font-mono, monospace); background: var(--overlay-medium); }
.markdown-editor :deep(.vditor-reset table) { display: block; max-width: 100%; overflow-x: auto; }
.markdown-editor :deep(.vditor-reset td), .markdown-editor :deep(.vditor-reset th) { border-color: var(--color-border-subtle); }
.markdown-editor :deep(.vditor-panel) { background: var(--color-bg-elevated, var(--color-bg)); color: var(--color-text-primary); border-color: var(--color-border-subtle); }
.markdown-editor :deep(.vditor-ir__marker) { color: var(--color-text-muted); }
.link-paste-menu { position: absolute; z-index: var(--z-popover); top: 72px; right: 12px; box-sizing: border-box; width: min(340px, calc(100% - 24px)); padding: var(--space-3); border: 1px solid var(--color-border-subtle); border-radius: 6px; background: var(--color-bg-elevated, var(--color-bg)); box-shadow: var(--shadow-md); }
.link-paste-menu__heading { font-weight: 600; }
.link-paste-menu__url, .link-paste-menu__status { margin-top: var(--space-1); color: var(--color-text-muted); font-size: var(--text-xs); }
.link-paste-menu__url { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link-paste-menu__input { box-sizing: border-box; width: 100%; margin-top: var(--space-2); }
.link-paste-menu__actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-3); }
@media (max-width: 600px) {
	.markdown-editor :deep(.vditor-ir .vditor-reset) { min-height: 200px; }
}
</style>

<style>
.markdown-editor ::highlight(jianyue-code-property) { color: var(--ctp-blue); }
.markdown-editor ::highlight(jianyue-code-string) { color: var(--ctp-green); }
.markdown-editor ::highlight(jianyue-code-number) { color: var(--ctp-peach); }
.markdown-editor ::highlight(jianyue-code-keyword) { color: var(--ctp-mauve); }
.markdown-editor ::highlight(jianyue-code-comment) { color: var(--color-text-muted); }
.markdown-editor ::highlight(jianyue-code-function) { color: var(--ctp-yellow); }
.markdown-editor ::highlight(jianyue-code-type) { color: var(--ctp-teal); }
.markdown-editor ::highlight(jianyue-code-variable) { color: var(--ctp-flamingo); }
.markdown-editor ::highlight(jianyue-code-punctuation) { color: var(--color-text-secondary); }
</style>