let ipcRenderer = null
try {
	ipcRenderer = require('electron').ipcRenderer
} catch {
	ipcRenderer = null
}

const INIT_KEY = 'jianyue.sticky.init'

function safeDispatch(channel, payload) {
	try {
		window.dispatchEvent(new CustomEvent(channel, { detail: payload }))
	} catch {
		/* best effort */
	}
}

function persistInit(payload, eventName) {
	if (!payload || typeof payload !== 'object') return
	try {
		window.sessionStorage.setItem(INIT_KEY, JSON.stringify(payload))
	} catch {
		/* best effort */
	}
	safeDispatch(eventName, payload)
}

function updateBootMessage(text) {
	try {
		var el = document.getElementById('boot-message')
		if (el && typeof text === 'string' && text.length > 0) el.textContent = text
	} catch {
		/* best effort */
	}
}

function navigateToAppUrl(appUrl) {
	if (!appUrl || typeof appUrl !== 'string' || appUrl.length === 0) return
	if (window.location.href === appUrl) return
	updateBootMessage('正在加载便签…')
	window.location.replace(appUrl)
}

function navigateToApp(payload) {
	if (!payload || typeof payload.appUrl !== 'string' || payload.appUrl.length === 0) return
	navigateToAppUrl(payload.appUrl)
}

if (ipcRenderer) {
	ipcRenderer.on('jianyue:sticky-window-state', function (_event, state) {
		safeDispatch('jianyue:sticky-window-state', state)
	})
	ipcRenderer.on('window', function (_event, payload) {
		persistInit(payload, 'jianyue:sticky-window-init')
		navigateToApp(payload)
	})

	ipcRenderer.on('jianyue:sticky-source-updated', function (_event, payload) {
		persistInit(payload, 'jianyue:sticky-source-updated')
		navigateToApp(payload)
	})
}

window.__JIANYUE_STICKY_INIT_KEY__ = INIT_KEY
