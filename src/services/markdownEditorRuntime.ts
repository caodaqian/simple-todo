import type Vditor from 'vditor';
import 'vditor/dist/index.css';
import localeUrl from 'vditor/dist/js/i18n/zh_CN.js?url';
import iconsUrl from 'vditor/dist/js/icons/ant.js?url';
import luteUrl from 'vditor/dist/js/lute/lute.min.js?url';
import highlightUrl from 'vditor/dist/js/highlight.js/highlight.min.js?url';

const pendingScripts = new Map<string, Promise<void>>();

const loadScript = (id: string, src: string): Promise<void> => {
	if (document.getElementById(id)) return Promise.resolve();
	const pending = pendingScripts.get(id);
	if (pending) return pending;
	const promise = new Promise<void>((resolve, reject) => {
		const script = document.createElement('script');
		script.src = src;
		script.onload = () => {
			script.id = id;
			resolve();
		};
		script.onerror = () => {
			script.remove();
			reject(new Error('编辑资源加载失败，请重新打开任务后重试'));
		};
		document.head.append(script);
	}).finally(() => pendingScripts.delete(id));
	pendingScripts.set(id, promise);
	return promise;
};

export const loadCodeHighlightRuntime = (): Promise<void> => loadScript('vditorHljsScript', highlightUrl);

export const loadMarkdownEditorRuntime = async (): Promise<typeof Vditor> => {
	const [module] = await Promise.all([
		import('vditor'),
		loadScript('vditorLuteScript', luteUrl),
		loadScript('vditorI18nScriptzh_CN', localeUrl),
		loadScript('vditorIconScript', iconsUrl),
	]);
	return module.default;
};