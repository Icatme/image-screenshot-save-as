import assert from "node:assert/strict";
import test from "node:test";

function createStorageArea(initial = {}, hooks = {}) {
	const state = { ...initial };

	return {
		state,
		async get(keys) {
			if (keys == null) {
				return { ...state };
			}
			if (typeof keys === "string") {
				return Object.hasOwn(state, keys) ? { [keys]: state[keys] } : {};
			}

			const result = { ...keys };
			for (const key of Object.keys(keys)) {
				if (Object.hasOwn(state, key)) {
					result[key] = state[key];
				}
			}
			return result;
		},
		async set(values) {
			Object.assign(state, values);
			hooks.onSet?.(values);
		},
		async remove(keys) {
			const normalizedKeys = Array.isArray(keys) ? keys : [keys];
			for (const key of normalizedKeys) {
				delete state[key];
			}
			hooks.onRemove?.(normalizedKeys);
		},
		async setAccessLevel() {},
	};
}

async function waitUntil(predicate, message, timeoutMilliseconds = 2_000) {
	const deadline = Date.now() + timeoutMilliseconds;
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error(message);
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function withPendingRecoveryHarness(
	{
		session = {},
		downloadItems = {},
		handleOffscreenMessage = async () => ({ ok: true }),
		captureConsoleErrors = false,
	},
	assertScenario,
) {
	let downloadChangedListener;
	let downloadSearchCalls = 0;
	let runtimeMessageListener;
	const notifications = [];
	const sessionEvents = [];
	const localArea = createStorageArea();
	const sessionArea = createStorageArea(session, {
		onSet(values) {
			sessionEvents.push({ type: "set", values: structuredClone(values) });
		},
		onRemove(keys) {
			sessionEvents.push({ type: "remove", keys: [...keys] });
		},
	});
	const catalog = {
		extActionTitle: { message: "save image" },
		notifyPartialScreenshotSavedTitle: { message: "partial saved" },
		notifyPartialScreenshotSavedMessage: {
			message: "partial $FORMAT$",
			placeholders: { format: { content: "$1" } },
		},
		notifyPartialScreenshotSavedAndCopiedMessage: {
			message: "partial $FORMAT$ copied",
			placeholders: { format: { content: "$1" } },
		},
		notifyPartialScreenshotSavedCopyFailedMessage: {
			message: "partial $FORMAT$ copy failed: $ERROR$",
			placeholders: {
				format: { content: "$1" },
				error: { content: "$2" },
			},
		},
	};
	const originalSetTimeout = globalThis.setTimeout;
	const originalConsoleError = console.error;
	const loggedErrors = [];
	if (captureConsoleErrors) {
		console.error = (...args) => {
			loggedErrors.push(args);
		};
	}
	globalThis.setTimeout = (callback, delay, ...args) => {
		if (delay === 8000) {
			return 0;
		}
		return originalSetTimeout(callback, delay, ...args);
	};

	globalThis.chrome = {
		runtime: {
			onInstalled: { addListener() {} },
			onStartup: { addListener() {} },
			onMessage: {
				addListener(listener) {
					runtimeMessageListener = listener;
				},
			},
			getURL(resource) {
				return resource.startsWith("_locales/")
					? `data:application/json,${encodeURIComponent(JSON.stringify(catalog))}`
					: `chrome-extension://test/${resource}`;
			},
			async getContexts() {
				return [];
			},
			async sendMessage(message) {
				return handleOffscreenMessage(message);
			},
		},
		i18n: {
			getUILanguage: () => "en",
			getMessage: (key) => key,
		},
		contextMenus: {
			onClicked: { addListener() {} },
		},
		downloads: {
			onChanged: {
				addListener(listener) {
					downloadChangedListener = listener;
				},
			},
			async search({ id }) {
				downloadSearchCalls += 1;
				return Object.hasOwn(downloadItems, id) ? [downloadItems[id]] : [];
			},
		},
		storage: {
			local: localArea,
			session: sessionArea,
			sync: createStorageArea({ localeOverride: "auto" }),
			onChanged: { addListener() {} },
		},
		action: {
			onClicked: { addListener() {} },
			async setTitle() {},
			async setBadgeText() {},
			async setBadgeBackgroundColor() {},
		},
		notifications: {
			async create(id, options) {
				notifications.push({ id, options });
				return id;
			},
		},
		offscreen: {
			async createDocument() {},
			async closeDocument() {},
		},
	};

	try {
		await import(
			`../src/background/service-worker.js?pending-recovery=${crypto.randomUUID()}`
		);
		await assertScenario({
			downloadChangedListener,
			getDownloadSearchCalls: () => downloadSearchCalls,
			localArea,
			loggedErrors,
			notifications,
			runtimeMessageListener,
			sessionArea,
			sessionEvents,
		});
	} finally {
		console.error = originalConsoleError;
		globalThis.setTimeout = originalSetTimeout;
		delete globalThis.chrome;
	}
}

test("restricted Chrome Web Store actions stop before script injection", async () => {
	let menuClickListener;
	let executeScriptCalls = 0;
	let resolveNotifications;
	let resolveFeedbackScheduled;
	const createdNotifications = [];
	const notificationsCreated = new Promise((resolve) => {
		resolveNotifications = resolve;
	});
	const feedbackScheduled = new Promise((resolve) => {
		resolveFeedbackScheduled = resolve;
	});
	const catalog = {
		errorExtensionGalleryRestricted: { message: "localized gallery restriction" },
		errorScreenshotScriptRestricted: {
			message: "localized screenshot restriction",
		},
		notifySaveFailedTitle: { message: "save failed" },
		extActionTitle: { message: "save image" },
	};
	const originalSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (callback, delay, ...args) => {
		if (delay === 8000) {
			resolveFeedbackScheduled();
			return 0;
		}
		return originalSetTimeout(callback, delay, ...args);
	};

	globalThis.chrome = {
		runtime: {
			onInstalled: { addListener() {} },
			onStartup: { addListener() {} },
			onMessage: { addListener() {} },
			getURL(resource) {
				if (resource.startsWith("_locales/")) {
					return `data:application/json,${encodeURIComponent(JSON.stringify(catalog))}`;
				}
				return `chrome-extension://test/${resource}`;
			},
			async getContexts() {
				return [];
			},
			async sendMessage() {
				return { ok: true };
			},
		},
		i18n: {
			getUILanguage: () => "en",
			getMessage: (key) => key,
		},
		contextMenus: {
			onClicked: {
				addListener(listener) {
					menuClickListener = listener;
				},
			},
		},
		downloads: {
			onChanged: { addListener() {} },
			async search() {
				return [];
			},
		},
		storage: {
			local: createStorageArea(),
			session: createStorageArea(),
			sync: createStorageArea({ localeOverride: "auto" }),
			onChanged: { addListener() {} },
		},
		action: {
			onClicked: { addListener() {} },
			async setTitle() {},
			async setBadgeText() {},
			async setBadgeBackgroundColor() {},
		},
		notifications: {
			async create(id, options) {
				createdNotifications.push({ id, options });
				if (createdNotifications.length === 2) {
					resolveNotifications([...createdNotifications]);
				}
				return id;
			},
		},
		scripting: {
			async executeScript() {
				executeScriptCalls += 1;
				throw new Error("The extensions gallery cannot be scripted.");
			},
		},
		offscreen: {
			async createDocument() {},
			async closeDocument() {},
		},
	};

	try {
		await import(
			`../src/background/service-worker.js?gallery-handler=${crypto.randomUUID()}`
		);
		menuClickListener(
			{
				menuItemId: "image:png",
				srcUrl: "blob:https://chromewebstore.google.com/image",
				pageUrl:
					"https://chromewebstore.google.com/detail/example/extension-id",
				frameId: 0,
			},
			{
				id: 7,
				windowId: 3,
				title: "Chrome Web Store",
			},
		);
		menuClickListener(
			{
				menuItemId: "screenshot:region:png",
				pageUrl:
					"https://chromewebstore.google.com/detail/example/extension-id",
			},
			{
				id: 7,
				windowId: 3,
				title: "Chrome Web Store",
				url: "https://chromewebstore.google.com/detail/example/extension-id",
			},
		);

		const notifications = await notificationsCreated;
		await feedbackScheduled;
		await Promise.resolve();
		assert.equal(executeScriptCalls, 0);
		assert.deepEqual(
			notifications.map(({ options }) => options.message).sort(),
			["localized gallery restriction", "localized screenshot restriction"],
		);
		for (const notification of notifications) {
			assert.equal(
				notification.options.iconUrl,
				"chrome-extension://test/assets/icons/icon-128.png",
			);
		}
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		delete globalThis.chrome;
	}
});

test(
	"region screenshot handler crops the captured bitmap before download",
	{ timeout: 5_000 },
	async () => {
		let menuClickListener;
		let downloadStarted = false;
		let resolveHandled;
		const handled = new Promise((resolve) => {
			resolveHandled = resolve;
		});
		const drawCalls = [];
		const canvasCalls = [];
		const downloadCalls = [];
		let bitmapClosed = false;
		const tab = {
			id: 17,
			windowId: 4,
			title: "Dashboard",
			url: "https://example.test/dashboard",
		};
		const sessionStorage = createStorageArea({}, {
			onRemove(keys) {
				if (downloadStarted && keys.includes("activeScreenshot")) {
					resolveHandled();
				}
			},
		});
		const originalCreateImageBitmap = globalThis.createImageBitmap;
		const originalOffscreenCanvas = globalThis.OffscreenCanvas;

		globalThis.createImageBitmap = async () => ({
			width: 200,
			height: 100,
			close() {
				bitmapClosed = true;
			},
		});
		globalThis.OffscreenCanvas = class {
			constructor(width, height) {
				this.width = width;
				this.height = height;
				canvasCalls.push({ width, height });
			}

			getContext(type, options) {
				assert.equal(type, "2d");
				assert.deepEqual(options, { alpha: true });
				return {
					drawImage(...args) {
						drawCalls.push(args);
					},
				};
			}

			async convertToBlob(options) {
				assert.deepEqual(options, { type: "image/png" });
				return new Blob(["cropped"], { type: options.type });
			}
		};

		globalThis.chrome = {
			runtime: {
				onInstalled: { addListener() {} },
				onStartup: { addListener() {} },
				onMessage: { addListener() {} },
				getURL(resource) {
					return resource.startsWith("_locales/")
						? `data:application/json,${encodeURIComponent("{}")}`
						: `chrome-extension://test/${resource}`;
				},
				async getContexts() {
					return [{}];
				},
				async sendMessage(message) {
					if (message.type === "COMMIT_BLOB_URL") {
						return { ok: true, url: "blob:test-region" };
					}
					if (message.type === "GET_OFFSCREEN_STATUS") {
						return { ok: true, activeOperations: 0, blobUrlCount: 1 };
					}
					return { ok: true };
				},
			},
			i18n: {
				getUILanguage: () => "en",
				getMessage: (key) => key,
			},
			contextMenus: {
				onClicked: {
					addListener(listener) {
						menuClickListener = listener;
					},
				},
			},
			downloads: {
				onChanged: { addListener() {} },
				async download(options) {
					downloadCalls.push(options);
					downloadStarted = true;
					return 29;
				},
				async search() {
					return [{ id: 29, state: "in_progress" }];
				},
				async cancel() {},
			},
			storage: {
				local: createStorageArea(),
				session: sessionStorage,
				sync: createStorageArea({ localeOverride: "auto" }),
				onChanged: { addListener() {} },
			},
			action: {
				onClicked: { addListener() {} },
				async setTitle() {},
				async setBadgeText() {},
				async setBadgeBackgroundColor() {},
			},
			notifications: {
				async create(id) {
					return id;
				},
			},
			scripting: {
				async executeScript(options) {
					assert.equal(options.func.name, "selectScreenshotRegion");
					return [
						{
							result: {
								cancelled: false,
								x: 10,
								y: 5,
								width: 50,
								height: 25,
								viewportWidth: 100,
								viewportHeight: 50,
							},
						},
					];
				},
			},
			tabs: {
				async query() {
					return [tab];
				},
				async captureVisibleTab(windowId, options) {
					assert.equal(windowId, tab.windowId);
					assert.deepEqual(options, { format: "png" });
					return "data:image/png;base64,AA==";
				},
				async get() {
					return tab;
				},
			},
			offscreen: {
				async createDocument() {},
				async closeDocument() {},
			},
		};

		try {
			await import(
				`../src/background/service-worker.js?region-handler=${crypto.randomUUID()}`
			);
			menuClickListener(
				{
					menuItemId: "screenshot:region:png",
					pageUrl: tab.url,
				},
				tab,
			);
			await handled;

			assert.deepEqual(canvasCalls, [{ width: 100, height: 50 }]);
			assert.equal(drawCalls.length, 1);
			assert.deepEqual(drawCalls[0].slice(1), [
				20,
				10,
				100,
				50,
				0,
				0,
				100,
				50,
			]);
			assert.equal(bitmapClosed, true);
			assert.deepEqual(downloadCalls, [
				{
					url: "blob:test-region",
					filename: "Dashboard-selected-area-screenshot.png",
					saveAs: true,
					conflictAction: "uniquify",
				},
			]);
		} finally {
			if (originalCreateImageBitmap === undefined) {
				delete globalThis.createImageBitmap;
			} else {
				globalThis.createImageBitmap = originalCreateImageBitmap;
			}
			if (originalOffscreenCanvas === undefined) {
				delete globalThis.OffscreenCanvas;
			} else {
				globalThis.OffscreenCanvas = originalOffscreenCanvas;
			}
			delete globalThis.chrome;
		}
	},
);

test(
	"full-page screenshot saves captured canvas when scrolling stalls",
	{ timeout: 5_000 },
	async () => {
		let menuClickListener;
		let resolveHandled;
		let downloadStarted = false;
		let captureCalls = 0;
		let scrollCalls = 0;
		let savedHistory = null;
		let recentActivity = null;
		const handled = new Promise((resolve) => {
			resolveHandled = resolve;
		});
		const drawCalls = [];
		const canvasCalls = [];
		const encodedCanvasCalls = [];
		const downloadCalls = [];
		const notifications = [];
		const tab = {
			id: 27,
			windowId: 5,
			title: "Long page",
			url: "https://example.test/long-page",
		};
		const catalog = {
			extActionTitle: { message: "save image" },
			errorScreenshotScrollStalled: { message: "scroll stalled" },
			notifyPartialScreenshotSavedTitle: { message: "partial saved" },
			notifyPartialScreenshotSavedMessage: {
				message: "partial $FORMAT$",
				placeholders: { format: { content: "$1" } },
			},
		};
		const sessionStorage = createStorageArea({}, {
			onRemove(keys) {
				if (downloadStarted && keys.includes("activeScreenshot")) {
					resolveHandled();
				}
			},
		});
		const localStorage = createStorageArea({}, {
			onSet(values) {
				if (Array.isArray(values.saveHistory)) {
					savedHistory = values.saveHistory;
				}
				if (Array.isArray(values.recentActivity)) {
					recentActivity = values.recentActivity;
				}
			},
		});
		const originalCreateImageBitmap = globalThis.createImageBitmap;
		const originalOffscreenCanvas = globalThis.OffscreenCanvas;
		const originalSetTimeout = globalThis.setTimeout;

		globalThis.setTimeout = (callback, delay, ...args) => {
			if (delay === 8000) {
				return 0;
			}
			return originalSetTimeout(callback, delay, ...args);
		};
		globalThis.createImageBitmap = async () => ({
			width: 100,
			height: 50,
			close() {},
		});
		globalThis.OffscreenCanvas = class {
			constructor(width, height) {
				this.width = width;
				this.height = height;
				canvasCalls.push({ width, height });
			}

			getContext(type, options) {
				assert.equal(type, "2d");
				assert.deepEqual(options, { alpha: true });
				return {
					drawImage(...args) {
						drawCalls.push(args);
					},
				};
			}

			async convertToBlob(options) {
				assert.deepEqual(options, { type: "image/png" });
				encodedCanvasCalls.push({ width: this.width, height: this.height });
				return new Blob(["partial"], { type: options.type });
			}
		};

		globalThis.chrome = {
			runtime: {
				onInstalled: { addListener() {} },
				onStartup: { addListener() {} },
				onMessage: { addListener() {} },
				getURL(resource) {
					return resource.startsWith("_locales/")
						? `data:application/json,${encodeURIComponent(JSON.stringify(catalog))}`
						: `chrome-extension://test/${resource}`;
				},
				async getContexts() {
					return [{}];
				},
				async sendMessage(message) {
					if (message.type === "COMMIT_BLOB_URL") {
						return { ok: true, url: "blob:test-partial" };
					}
					if (message.type === "GET_OFFSCREEN_STATUS") {
						return { ok: true, activeOperations: 0, blobUrlCount: 1 };
					}
					return { ok: true };
				},
			},
			i18n: {
				getUILanguage: () => "en",
				getMessage: (key) => key,
			},
			contextMenus: {
				onClicked: {
					addListener(listener) {
						menuClickListener = listener;
					},
				},
			},
			downloads: {
				onChanged: { addListener() {} },
				async download(options) {
					downloadCalls.push(options);
					downloadStarted = true;
					return 41;
				},
				async search() {
					return [
						{
							id: 41,
							state: "complete",
							filename: "C:\\Downloads\\Long-page-full-page-screenshot.png",
						},
					];
				},
				async cancel() {},
			},
			storage: {
				local: localStorage,
				session: sessionStorage,
				sync: createStorageArea({ localeOverride: "es", copyPathAfterSave: false }),
				onChanged: { addListener() {} },
			},
			action: {
				onClicked: { addListener() {} },
				async setTitle() {},
				async setBadgeText() {},
				async setBadgeBackgroundColor() {},
			},
			notifications: {
				async create(id, options) {
					notifications.push({ id, options });
					return id;
				},
			},
			scripting: {
				async executeScript(options) {
					switch (options.func.name) {
						case "preparePageForScreenshot":
							return [
								{
									documentId: "document-1",
									result: {
										recoveryToken: "capture-1",
										scrollTarget: "window",
										originalScrollX: 0,
										originalScrollY: 0,
										viewportWidth: 100,
										viewportHeight: 50,
										pageHeight: 120,
										maxScrollY: 70,
										devicePixelRatio: 1,
									},
								},
							];
						case "scrollPageForScreenshot":
							scrollCalls += 1;
							return [
								{ result: { scrollY: scrollCalls === 1 ? 0 : 50 } },
							];
						case "isPagePreparedForScreenshot":
						case "restorePageAfterScreenshot":
							return [{ result: true }];
						default:
							throw new Error(`Unexpected script: ${options.func.name}`);
					}
				},
			},
			tabs: {
				async query() {
					return [tab];
				},
				async captureVisibleTab(windowId, options) {
					assert.equal(windowId, tab.windowId);
					assert.deepEqual(options, { format: "png" });
					captureCalls += 1;
					return "data:image/png;base64,AA==";
				},
				async get() {
					return tab;
				},
			},
			offscreen: {
				async createDocument() {},
				async closeDocument() {},
			},
		};

		try {
			await import(
				`../src/background/service-worker.js?partial-handler=${crypto.randomUUID()}`
			);
			menuClickListener(
				{
					menuItemId: "screenshot:full-page:png",
					pageUrl: tab.url,
				},
				tab,
			);
			await handled;

			assert.equal(captureCalls, 3);
			assert.equal(scrollCalls, 3);
			assert.deepEqual(canvasCalls, [
				{ width: 100, height: 120 },
				{ width: 100, height: 100 },
			]);
			assert.deepEqual(encodedCanvasCalls, [{ width: 100, height: 100 }]);
			assert.ok(drawCalls.length >= 3);
			assert.deepEqual(downloadCalls, [
				{
					url: "blob:test-partial",
					filename: "Long-page-full-page-screenshot-partial.png",
					saveAs: true,
					conflictAction: "uniquify",
				},
			]);
			assert.equal(savedHistory?.[0]?.partialCapture, true);
			assert.equal(savedHistory?.[0]?.partialReason, "scroll_stalled");
			assert.equal(savedHistory?.[0]?.capturedHeight, 100);
			assert.equal(savedHistory?.[0]?.totalHeight, 120);
			assert.equal(recentActivity?.[0]?.status, "warning");
			assert.equal(notifications.at(-1)?.options.title, "partial saved");
			assert.equal(notifications.at(-1)?.options.message, "partial PNG");
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			if (originalCreateImageBitmap === undefined) {
				delete globalThis.createImageBitmap;
			} else {
				globalThis.createImageBitmap = originalCreateImageBitmap;
			}
			if (originalOffscreenCanvas === undefined) {
				delete globalThis.OffscreenCanvas;
			} else {
				globalThis.OffscreenCanvas = originalOffscreenCanvas;
			}
			delete globalThis.chrome;
		}
	},
);

test(
	"first full-page frame failure does not start a download",
	{ timeout: 5_000 },
	async () => {
		let menuClickListener;
		let downloadCalls = 0;
		const notifications = [];
		let resolveHandled;
		const handled = new Promise((resolve) => {
			resolveHandled = resolve;
		});
		const tab = {
			id: 37,
			windowId: 6,
			title: "Broken page",
			url: "https://example.test/broken-page",
		};
		let screenshotLeaseStored = false;
		const sessionStorage = createStorageArea({}, {
			onSet(values) {
				if (values.activeScreenshot) {
					screenshotLeaseStored = true;
				}
			},
			onRemove(keys) {
				if (screenshotLeaseStored && keys.includes("activeScreenshot")) {
					resolveHandled();
				}
			},
		});
		const originalSetTimeout = globalThis.setTimeout;
		globalThis.setTimeout = (callback, delay, ...args) => {
			if (delay === 8000) {
				return 0;
			}
			return originalSetTimeout(callback, delay, ...args);
		};
		globalThis.chrome = {
			runtime: {
				onInstalled: { addListener() {} },
				onStartup: { addListener() {} },
				onMessage: { addListener() {} },
				getURL(resource) {
					return resource.startsWith("_locales/")
						? `data:application/json,${encodeURIComponent(JSON.stringify({
								extActionTitle: { message: "save image" },
								notifySaveFailedTitle: { message: "save failed" },
							}))}`
						: `chrome-extension://test/${resource}`;
				},
				async getContexts() {
					return [];
				},
				async sendMessage() {
					return { ok: true };
				},
			},
			i18n: {
				getUILanguage: () => "en",
				getMessage: (key) => key,
			},
			contextMenus: {
				onClicked: {
					addListener(listener) {
						menuClickListener = listener;
					},
				},
			},
			downloads: {
				onChanged: { addListener() {} },
				async download() {
					downloadCalls += 1;
					return 51;
				},
				async search() {
					return [];
				},
			},
			storage: {
				local: createStorageArea(),
				session: sessionStorage,
				sync: createStorageArea({ localeOverride: "auto" }),
				onChanged: { addListener() {} },
			},
			action: {
				onClicked: { addListener() {} },
				async setTitle() {},
				async setBadgeText() {},
				async setBadgeBackgroundColor() {},
			},
			notifications: {
				async create(id, options) {
					notifications.push({ id, options });
					return id;
				},
			},
			scripting: {
				async executeScript(options) {
					switch (options.func.name) {
						case "preparePageForScreenshot":
							return [
								{
									documentId: "document-first-frame",
									result: {
										recoveryToken: "capture-first-frame",
										scrollTarget: "window",
										originalScrollX: 0,
										originalScrollY: 0,
										viewportWidth: 100,
										viewportHeight: 50,
										pageHeight: 120,
										maxScrollY: 70,
										devicePixelRatio: 1,
									},
								},
							];
						case "scrollPageForScreenshot":
							return [{ result: { scrollY: 0 } }];
						case "restorePageAfterScreenshot":
							return [{ result: true }];
						default:
							throw new Error(`Unexpected script: ${options.func.name}`);
					}
				},
			},
			tabs: {
				async query() {
					return [tab];
				},
				async captureVisibleTab() {
					throw new Error("first frame failed");
				},
				async get() {
					return tab;
				},
			},
			offscreen: {
				async createDocument() {},
				async closeDocument() {},
			},
		};

		try {
			await import(
				`../src/background/service-worker.js?first-frame=${crypto.randomUUID()}`
			);
			menuClickListener(
				{
					menuItemId: "screenshot:full-page:png",
					pageUrl: tab.url,
				},
				tab,
			);
			await handled;

			assert.equal(downloadCalls, 0);
			assert.equal(notifications.at(-1)?.options.title, "save failed");
			assert.equal(notifications.at(-1)?.options.message, "first frame failed");
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			delete globalThis.chrome;
		}
	},
);

test("partial copy-path feedback distinguishes warning from copy failure", async (t) => {
	for (const scenario of [
		{ name: "copied", copyFails: false, expectedStatus: "warning" },
		{ name: "copy failed", copyFails: true, expectedStatus: "error" },
	]) {
		await t.test(scenario.name, async () => {
			const downloadId = scenario.copyFails ? 62 : 61;
			const pendingKey = `pendingDownload:${downloadId}`;
			await withPendingRecoveryHarness(
				{
					session: {
						[pendingKey]: {
							historyId: `partial-copy-${downloadId}`,
							action: "copy-path",
							captureType: "screenshot",
							screenshotMode: "full-page",
							partialCapture: true,
							partialReason: "scroll_stalled",
							capturedHeight: 100,
							totalHeight: 120,
							format: "png",
							requestedPath: "page-full-page-screenshot-partial.png",
							objectUrl: `blob:partial-${downloadId}`,
							createdAt: "2026-08-23T00:00:00.000Z",
						},
					},
					downloadItems: {
						[downloadId]: {
							id: downloadId,
							state: "complete",
							filename: `C:\\Downloads\\partial-${downloadId}.png`,
						},
					},
					handleOffscreenMessage: async (message) => {
						if (message.type === "WRITE_TEXT" && scenario.copyFails) {
							return { ok: false, error: "copy denied" };
						}
						return { ok: true };
					},
				},
				async ({ localArea, sessionArea }) => {
					await waitUntil(
						() => !Object.hasOwn(sessionArea.state, pendingKey),
						`Pending copy-path download ${downloadId} was not finalized.`,
					);
					assert.equal(
						localArea.state.recentActivity?.[0]?.status,
						scenario.expectedStatus,
					);
					assert.equal(
						localArea.state.saveHistory?.[0]?.copiedPath,
						!scenario.copyFails,
					);
					assert.equal(
						localArea.state.saveHistory?.[0]?.partialReason,
						"scroll_stalled",
					);
				},
			);
		});
	}
});

test("failed Blob URL cleanup is retained as cleanup-only work and retried", async () => {
	const downloadId = 71;
	const pendingKey = `pendingDownload:${downloadId}`;
	let revokeCalls = 0;

	await withPendingRecoveryHarness(
		{
			session: {
				[pendingKey]: {
					historyId: "cleanup-retry",
					action: "save",
					captureType: "screenshot",
					screenshotMode: "full-page",
					partialCapture: true,
					partialReason: "capture_failed",
					capturedHeight: 80,
					totalHeight: 120,
					format: "png",
					requestedPath: "page-full-page-screenshot-partial.png",
					objectUrl: "blob:cleanup-retry",
					createdAt: "2026-08-23T00:00:00.000Z",
				},
			},
			downloadItems: {
				[downloadId]: {
					id: downloadId,
					state: "complete",
					filename: "C:\\Downloads\\partial.png",
				},
			},
			handleOffscreenMessage: async (message) => {
				if (message.type === "REVOKE_BLOB_URL") {
					revokeCalls += 1;
					return revokeCalls === 1
						? { ok: false, error: "offscreen unavailable" }
						: { ok: true };
				}
				return { ok: true };
			},
			captureConsoleErrors: true,
		},
		async ({
			downloadChangedListener,
			localArea,
			loggedErrors,
			sessionArea,
			sessionEvents,
		}) => {
			await waitUntil(
				() => sessionArea.state[pendingKey]?.cleanupOnly === true,
				"Failed cleanup was not retained as cleanup-only pending work.",
			);
			assert.ok(
				sessionEvents.some(
					(event) =>
						event.type === "set" && event.values[pendingKey]?.cleanupOnly === true,
				),
			);

			downloadChangedListener({
				id: downloadId,
				state: { current: "complete" },
			});
			await waitUntil(
				() => !Object.hasOwn(sessionArea.state, pendingKey),
				"Cleanup-only pending work was not removed after a successful retry.",
			);

			assert.equal(revokeCalls, 2);
			assert.equal(localArea.state.saveHistory?.length, 1);
			assert.equal(localArea.state.recentActivity?.length, 1);
			assert.ok(
				loggedErrors.some(([message]) =>
					String(message).includes("Failed to revoke a pending download blob URL"),
				),
			);
		},
	);
});

test("an offscreen self-reap drains matching cleanup-only work", async () => {
	const downloadId = 72;
	const pendingKey = `pendingDownload:${downloadId}`;
	const objectUrl = "blob:self-reaped";

	await withPendingRecoveryHarness(
		{
			session: {
				[pendingKey]: {
					cleanupOnly: true,
					objectUrl,
				},
			},
			handleOffscreenMessage: async (message) => {
				if (message.type === "REVOKE_BLOB_URL") {
					return { ok: false, error: "offscreen unavailable" };
				}
				return { ok: true };
			},
			captureConsoleErrors: true,
		},
		async ({ localArea, runtimeMessageListener, sessionArea }) => {
			await waitUntil(
				() => sessionArea.state[pendingKey]?.cleanupOnly === true,
				"Cleanup-only work was not retained before owner reaping.",
			);
			const authorization = await new Promise((resolve) => {
				assert.equal(
					runtimeMessageListener(
						{ type: "CAN_REAP_BLOB_URL", url: objectUrl },
						{},
						resolve,
					),
					true,
				);
			});
			assert.deepEqual(authorization, { ok: true, reap: true });
			const response = await new Promise((resolve) => {
				assert.equal(
					runtimeMessageListener(
						{ type: "BLOB_URL_REAPED", url: objectUrl },
						{},
						resolve,
					),
					true,
				);
			});
			assert.deepEqual(response, { ok: true });
			assert.equal(Object.hasOwn(sessionArea.state, pendingKey), false);
			assert.equal(localArea.state.saveHistory, undefined);
			assert.equal(localArea.state.recentActivity, undefined);
		},
	);
});

test("the worker denies owner reaping while a download is still active", async () => {
	const downloadId = 73;
	const pendingKey = `pendingDownload:${downloadId}`;
	const objectUrl = "blob:active-download";

	await withPendingRecoveryHarness(
		{
			session: {
				[pendingKey]: {
					cleanupOnly: false,
					objectUrl,
				},
			},
			downloadItems: {
				[downloadId]: { id: downloadId, state: "in_progress" },
			},
		},
		async ({ getDownloadSearchCalls, runtimeMessageListener, sessionArea }) => {
			await waitUntil(
				() => getDownloadSearchCalls() > 0,
				"Runtime recovery did not inspect the active download.",
			);
			const authorization = await new Promise((resolve) => {
				assert.equal(
					runtimeMessageListener(
						{ type: "CAN_REAP_BLOB_URL", url: objectUrl },
						{},
						resolve,
					),
					true,
				);
			});
			assert.deepEqual(authorization, { ok: true, reap: false });
			assert.equal(sessionArea.state[pendingKey]?.cleanupOnly, false);
		},
	);
});

test("one malformed pending download does not block recovery of later records", async () => {
	const malformedKey = "pendingDownload:81";
	const validKey = "pendingDownload:82";

	await withPendingRecoveryHarness(
		{
			session: {
				[malformedKey]: "not-an-object",
				[validKey]: {
					historyId: "valid-recovery",
					action: "save",
					format: "png",
					requestedPath: "valid.png",
					objectUrl: "blob:valid-recovery",
					createdAt: "2026-08-23T00:00:00.000Z",
				},
			},
			downloadItems: {
				82: {
					id: 82,
					state: "complete",
					filename: "C:\\Downloads\\valid.png",
				},
			},
		},
		async ({ localArea, sessionArea }) => {
			await waitUntil(
				() =>
					!Object.hasOwn(sessionArea.state, malformedKey) &&
					!Object.hasOwn(sessionArea.state, validKey),
				"Pending recovery did not isolate and drain malformed work.",
			);
			assert.equal(localArea.state.saveHistory?.[0]?.id, "valid-recovery");
		},
	);
});

test("context menus flatten actions, promote default screenshot format, and sync copy-path checkbox", async () => {
	let installedListener;
	let menuClickListener;
	let storageChangedListener;
	const createdMenus = [];
	const updatedMenus = [];
	const copiedTexts = [];
	const syncStorage = createStorageArea({
		localeOverride: "de",
		copyPathAfterSave: true,
		defaultScreenshotFormat: "png",
	});
	const localStorage = createStorageArea();
	const sessionStorage = createStorageArea();
	const catalog = {
		extActionTitle: { message: "Image & Screenshot Save As" },
		menuRoot: { message: "Image Save As" },
		menuImageOriginal: { message: "Save original" },
		menuCopyPathAfterSave: { message: "Copy file path after saving" },
		menuScreenshotRoot: { message: "Page Screenshot As" },
		menuScreenshotVisible: { message: "Visible Page" },
		menuScreenshotRegion: { message: "Select Area" },
		menuScreenshotFullPage: { message: "Full Page" },
		menuScreenshotModeWithFormat: {
			message: "$MODE$ ($FORMAT$)",
			placeholders: {
				mode: { content: "$1" },
				format: { content: "$2" },
			},
		},
		menuScreenshotOtherFormats: { message: "Other formats" },
		notifySavedAndCopiedTitle: { message: "Saved and copied" },
		notifySavedAndCopiedMessage: {
			message: "Saved as $FORMAT$ and copied.",
			placeholders: { format: { content: "$1" } },
		},
		notifyScreenshotSavedTitle: { message: "Screenshot saved" },
		notifyScreenshotSavedMessage: {
			message: "Screenshot saved as $FORMAT$.",
			placeholders: { format: { content: "$1" } },
		},
	};
	const tab = {
		id: 91,
		windowId: 9,
		title: "Example",
		url: "https://example.test/",
	};
	const originalCreateImageBitmap = globalThis.createImageBitmap;
	const originalOffscreenCanvas = globalThis.OffscreenCanvas;
	const originalSetTimeout = globalThis.setTimeout;
	let nextDownloadId = 900;

	globalThis.setTimeout = (callback, delay, ...args) => {
		if (delay === 8000) {
			return 0;
		}
		return originalSetTimeout(callback, delay <= 550 ? 0 : delay, ...args);
	};
	globalThis.createImageBitmap = async () => ({
		width: 10,
		height: 10,
		close() {},
	});
	globalThis.OffscreenCanvas = class {
		constructor(width, height) {
			this.width = width;
			this.height = height;
		}
		getContext() {
			return { drawImage() {}, fillRect() {} };
		}
		async convertToBlob({ type }) {
			return new Blob(["img"], { type });
		}
	};

	globalThis.chrome = {
		runtime: {
			onInstalled: {
				addListener(listener) {
					installedListener = listener;
				},
			},
			onStartup: { addListener() {} },
			onMessage: { addListener() {} },
			getURL(resource) {
				return resource.startsWith("_locales/")
					? `data:application/json,${encodeURIComponent(JSON.stringify(catalog))}`
					: `chrome-extension://test/${resource}`;
			},
			async getContexts() {
				return [{}];
			},
			async sendMessage(message) {
				if (message.type === "COMMIT_BLOB_URL") {
					return { ok: true, url: `blob:menu-${nextDownloadId}` };
				}
				if (message.type === "WRITE_TEXT") {
					copiedTexts.push(message.text);
					return { ok: true };
				}
				if (message.type === "GET_OFFSCREEN_STATUS") {
					return { ok: true, activeOperations: 0, blobUrlCount: 0 };
				}
				return { ok: true };
			},
		},
		i18n: {
			getUILanguage: () => "en",
			getMessage: (key) => key,
		},
		contextMenus: {
			onClicked: {
				addListener(listener) {
					menuClickListener = listener;
				},
			},
			async removeAll() {
				createdMenus.length = 0;
			},
			create(menu) {
				createdMenus.push(menu);
			},
			async update(id, properties) {
				updatedMenus.push({ id, properties });
				const entry = createdMenus.find((menu) => menu.id === id);
				if (entry) {
					Object.assign(entry, properties);
				}
			},
		},
		downloads: {
			onChanged: { addListener() {} },
			async download() {
				return ++nextDownloadId;
			},
			async search({ id }) {
				return [
					{
						id,
						state: "complete",
						filename: `C:\\Downloads\\file-${id}.png`,
					},
				];
			},
			async cancel() {},
		},
		storage: {
			local: localStorage,
			session: sessionStorage,
			sync: syncStorage,
			onChanged: {
				addListener(listener) {
					storageChangedListener = listener;
				},
			},
		},
		action: {
			onClicked: { addListener() {} },
			async setTitle() {},
			async setBadgeText() {},
			async setBadgeBackgroundColor() {},
		},
		notifications: {
			async create(id) {
				return id;
			},
		},
		tabs: {
			async query() {
				return [tab];
			},
			async captureVisibleTab() {
				return "data:image/png;base64,AA==";
			},
			async get() {
				return tab;
			},
		},
		offscreen: {
			async createDocument() {},
			async closeDocument() {},
		},
	};

	try {
		await import(
			`../src/background/service-worker.js?menu-sync=${crypto.randomUUID()}`
		);
		installedListener();
		await waitUntil(
			() => createdMenus.some((menu) => menu.id === "toggle:copy-path:page"),
			"Context menus were not built on install.",
		);

		assert.deepEqual(
			createdMenus
				.filter((menu) => menu.parentId === "img-save-as")
				.map((menu) => ({
					id: menu.id,
					type: menu.type,
					checked: menu.checked,
				})),
			[
				{ id: "image:png", type: undefined, checked: undefined },
				{ id: "image:jpg", type: undefined, checked: undefined },
				{ id: "image:webp", type: undefined, checked: undefined },
				{ id: "image:pdf", type: undefined, checked: undefined },
				{ id: "image:original", type: undefined, checked: undefined },
				{ id: "image:copy-path-separator", type: "separator", checked: undefined },
				{ id: "toggle:copy-path:image", type: "checkbox", checked: true },
			],
		);
		assert.deepEqual(
			createdMenus
				.filter((menu) => menu.parentId === "page-screenshot-as")
				.map((menu) => ({
					id: menu.id,
					title: menu.title,
					type: menu.type,
					checked: menu.checked,
				})),
			[
				{ id: "screenshot:visible:png", title: "Visible Page (PNG)", type: undefined, checked: undefined },
				{ id: "screenshot:region:png", title: "Select Area (PNG)", type: undefined, checked: undefined },
				{ id: "screenshot:full-page:png", title: "Full Page (PNG)", type: undefined, checked: undefined },
				{ id: "screenshot-other-formats", title: "Other formats", type: undefined, checked: undefined },
				{ id: "screenshot:copy-path-separator", title: undefined, type: "separator", checked: undefined },
				{ id: "toggle:copy-path:page", title: "Copy file path after saving", type: "checkbox", checked: true },
			],
		);
		assert.deepEqual(
			createdMenus
				.filter((menu) => menu.parentId === "screenshot-other-formats")
				.map((menu) => menu.id),
			["screenshot-other-format:jpg", "screenshot-other-format:webp", "screenshot-other-format:pdf"],
		);

		menuClickListener({ menuItemId: "screenshot:visible:png", pageUrl: tab.url }, tab);
		await waitUntil(
			() => localStorage.state.saveHistory?.length === 1,
			"First screenshot did not complete.",
		);
		assert.equal(localStorage.state.saveHistory[0].action, "copy-path");
		assert.deepEqual(copiedTexts, ["C:\\Downloads\\file-901.png"]);

		menuClickListener(
			{ menuItemId: "toggle:copy-path:image", checked: false },
			tab,
		);
		await waitUntil(
			() => syncStorage.state.copyPathAfterSave === false,
			"Toggling copy-path checkbox did not persist false.",
		);
		assert.equal(
			createdMenus.find((menu) => menu.id === "toggle:copy-path:image")?.checked,
			false,
		);
		assert.equal(
			createdMenus.find((menu) => menu.id === "toggle:copy-path:page")?.checked,
			false,
		);
		assert.ok(
			updatedMenus.some(
				(entry) =>
					entry.id === "toggle:copy-path:page" && entry.properties.checked === false,
			),
		);

		menuClickListener({ menuItemId: "screenshot:visible:png", pageUrl: tab.url }, tab);
		await waitUntil(
			() => localStorage.state.saveHistory?.length === 2,
			"Second screenshot did not complete.",
		);
		assert.equal(localStorage.state.saveHistory[0].action, "save");
		assert.equal(copiedTexts.length, 1);

		syncStorage.state.defaultScreenshotFormat = "jpg";
		storageChangedListener(
			{ defaultScreenshotFormat: { oldValue: "png", newValue: "jpg" } },
			"sync",
		);
		await waitUntil(
			() =>
				createdMenus.some(
					(menu) =>
						menu.id === "screenshot:visible:jpg" &&
						menu.parentId === "page-screenshot-as",
				),
			"Screenshot menu did not rebuild for updated default format.",
		);
		assert.equal(
			createdMenus.find((menu) => menu.id === "screenshot:visible:jpg")?.title,
			"Visible Page (JPG)",
		);
		assert.deepEqual(
			createdMenus
				.filter((menu) => menu.parentId === "screenshot-other-formats")
				.map((menu) => menu.id),
			["screenshot-other-format:png", "screenshot-other-format:webp", "screenshot-other-format:pdf"],
		);
		assert.equal(
			createdMenus.find((menu) => menu.id === "toggle:copy-path:page")?.checked,
			false,
		);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		if (originalCreateImageBitmap === undefined) {
			delete globalThis.createImageBitmap;
		} else {
			globalThis.createImageBitmap = originalCreateImageBitmap;
		}
		if (originalOffscreenCanvas === undefined) {
			delete globalThis.OffscreenCanvas;
		} else {
			globalThis.OffscreenCanvas = originalOffscreenCanvas;
		}
		delete globalThis.chrome;
	}
});

test("image:original downloads raw GIF bytes without canvas re-encoding and copies path", async () => {
	let menuClickListener;
	let decodeCalled = false;
	const downloadCalls = [];
	const copiedTexts = [];
	const uploadedBase64 = [];
	const localStorage = createStorageArea();
	const sessionStorage = createStorageArea();
	const gifBytes = new Uint8Array([
		0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x02, 0x00, 0x00, 0x3b,
	]);
	const originalFetch = globalThis.fetch;
	const originalCreateImageBitmap = globalThis.createImageBitmap;
	const originalSetTimeout = globalThis.setTimeout;

	globalThis.setTimeout = (callback, delay, ...args) => {
		if (delay === 8000) {
			return 0;
		}
		return originalSetTimeout(callback, delay, ...args);
	};
	globalThis.createImageBitmap = async () => {
		decodeCalled = true;
		throw new Error("Original GIF save must not decode via createImageBitmap");
	};
	globalThis.fetch = async (url) => {
		if (String(url).startsWith("data:application/json,")) {
			return originalFetch(url);
		}
		return new Response(gifBytes, {
			status: 200,
			headers: { "content-type": "image/gif" },
		});
	};

	globalThis.chrome = {
		runtime: {
			onInstalled: { addListener() {} },
			onStartup: { addListener() {} },
			onMessage: { addListener() {} },
			getURL(resource) {
				return resource.startsWith("_locales/")
					? `data:application/json,${encodeURIComponent("{}")}`
					: `chrome-extension://test/${resource}`;
			},
			async getContexts() {
				return [{}];
			},
			async sendMessage(message) {
				if (message.type === "APPEND_BLOB_URL_CHUNK") {
					uploadedBase64.push(message.base64);
					return { ok: true };
				}
				if (message.type === "COMMIT_BLOB_URL") {
					return { ok: true, url: "blob:original-gif" };
				}
				if (message.type === "WRITE_TEXT") {
					copiedTexts.push(message.text);
					return { ok: true };
				}
				if (message.type === "GET_OFFSCREEN_STATUS") {
					return { ok: true, activeOperations: 0, blobUrlCount: 0 };
				}
				return { ok: true };
			},
		},
		i18n: {
			getUILanguage: () => "en",
			getMessage: (key) => key,
		},
		contextMenus: {
			onClicked: {
				addListener(listener) {
					menuClickListener = listener;
				},
			},
		},
		downloads: {
			onChanged: { addListener() {} },
			async download(options) {
				downloadCalls.push(options);
				return 951;
			},
			async search() {
				return [
					{
						id: 951,
						state: "complete",
						filename: "C:\\Downloads\\party-parrot.gif",
					},
				];
			},
			async cancel() {},
		},
		storage: {
			local: localStorage,
			session: sessionStorage,
			sync: createStorageArea({ localeOverride: "auto", copyPathAfterSave: true }),
			onChanged: { addListener() {} },
		},
		action: {
			onClicked: { addListener() {} },
			async setTitle() {},
			async setBadgeText() {},
			async setBadgeBackgroundColor() {},
		},
		notifications: {
			async create(id) {
				return id;
			},
		},
		offscreen: {
			async createDocument() {},
			async closeDocument() {},
		},
	};

	try {
		await import(
			`../src/background/service-worker.js?original-gif=${crypto.randomUUID()}`
		);
		menuClickListener(
			{
				menuItemId: "image:original",
				srcUrl: "https://cdn.example.test/gifs/party-parrot.gif",
				pageUrl: "https://example.test/post",
				frameId: 0,
			},
			{
				id: 92,
				windowId: 10,
				title: "Post",
			},
		);
		await waitUntil(
			() => localStorage.state.saveHistory?.length === 1,
			"Original GIF save did not complete.",
		);

		assert.equal(decodeCalled, false);
		assert.deepEqual(
			new Uint8Array(Buffer.from(uploadedBase64.join(""), "base64")),
			gifBytes,
		);
		assert.deepEqual(downloadCalls, [
			{
				url: "blob:original-gif",
				filename: "party-parrot.gif",
				saveAs: true,
				conflictAction: "uniquify",
			},
		]);
		assert.equal(localStorage.state.saveHistory[0].format, "gif");
		assert.equal(localStorage.state.saveHistory[0].action, "copy-path");
		assert.deepEqual(copiedTexts, ["C:\\Downloads\\party-parrot.gif"]);
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.setTimeout = originalSetTimeout;
		if (originalCreateImageBitmap === undefined) {
			delete globalThis.createImageBitmap;
		} else {
			globalThis.createImageBitmap = originalCreateImageBitmap;
		}
		delete globalThis.chrome;
	}
});

test("popup START_SCREENSHOT validates sender and triggers visible capture", async () => {
	let runtimeMessageListener;
	const downloadCalls = [];
	const tab = {
		id: 63,
		windowId: 8,
		active: true,
		title: "Popup Target",
		url: "https://example.test/popup-target",
	};
	const originalCreateImageBitmap = globalThis.createImageBitmap;
	const originalOffscreenCanvas = globalThis.OffscreenCanvas;
	const originalSetTimeout = globalThis.setTimeout;

	globalThis.setTimeout = (callback, delay, ...args) => {
		if (delay === 8000) {
			return 0;
		}
		return originalSetTimeout(callback, delay, ...args);
	};
	globalThis.createImageBitmap = async () => ({
		width: 40,
		height: 30,
		close() {},
	});
	globalThis.OffscreenCanvas = class {
		constructor(width, height) {
			this.width = width;
			this.height = height;
		}
		getContext() {
			return {
				fillStyle: "",
				fillRect() {},
				drawImage() {},
			};
		}
		async convertToBlob(options) {
			return new Blob(["visible-jpg"], { type: options.type });
		}
	};

	const localStorage = createStorageArea();
	const sessionStorage = createStorageArea();
	globalThis.chrome = {
		runtime: {
			onInstalled: { addListener() {} },
			onStartup: { addListener() {} },
			onMessage: {
				addListener(listener) {
					runtimeMessageListener = listener;
				},
			},
			getURL(resource) {
				return resource.startsWith("_locales/")
					? `data:application/json,${encodeURIComponent("{}")}`
					: `chrome-extension://test/${resource}`;
			},
			async getContexts() {
				return [{}];
			},
			async sendMessage(message) {
				if (message.type === "COMMIT_BLOB_URL") {
					return { ok: true, url: "blob:popup-visible" };
				}
				if (message.type === "GET_OFFSCREEN_STATUS") {
					return { ok: true, activeOperations: 0, blobUrlCount: 0 };
				}
				return { ok: true };
			},
		},
		i18n: {
			getUILanguage: () => "en",
			getMessage: (key) => key,
		},
		extension: {
			isAllowedFileSchemeAccess(callback) {
				callback(false);
			},
		},
		contextMenus: {
			onClicked: { addListener() {} },
		},
		downloads: {
			onChanged: { addListener() {} },
			async download(options) {
				downloadCalls.push(options);
				return 711;
			},
			async search() {
				return [
					{
						id: 711,
						state: "complete",
						filename: "C:\\Downloads\\Popup-Target-visible-screenshot.jpg",
					},
				];
			},
			async cancel() {},
		},
		tabs: {
			async get(tabId) {
				return tabId === tab.id ? tab : null;
			},
			async query() {
				return [tab];
			},
			async captureVisibleTab() {
				return "data:image/png;base64,AA==";
			},
		},
		storage: {
			local: localStorage,
			session: sessionStorage,
			sync: createStorageArea({ localeOverride: "auto", copyPathAfterSave: false }),
			onChanged: { addListener() {} },
		},
		action: {
			async setTitle() {},
			async setBadgeText() {},
			async setBadgeBackgroundColor() {},
		},
		notifications: {
			async create(id) {
				return id;
			},
		},
		offscreen: {
			async createDocument() {},
			async closeDocument() {},
		},
	};

	function sendRuntimeMessage(message, sender) {
		return new Promise((resolve) => {
			const asyncReply = runtimeMessageListener(message, sender, resolve);
			assert.equal(asyncReply, true);
		});
	}

	try {
		await import(
			`../src/background/service-worker.js?popup-start=${crypto.randomUUID()}`
		);

		const foreignResponse = await sendRuntimeMessage(
			{ type: "START_SCREENSHOT", mode: "visible", format: "jpg", tabId: tab.id },
			{ url: "https://evil.example/popup.html" },
		);
		assert.equal(foreignResponse.ok, false);
		assert.equal(downloadCalls.length, 0);

		const validResponse = await sendRuntimeMessage(
			{
				type: "START_SCREENSHOT",
				mode: "visible",
				format: "jpg",
				tabId: tab.id,
				windowId: tab.windowId,
			},
			{ url: "chrome-extension://test/src/popup/popup.html" },
		);
		assert.deepEqual(validResponse, { ok: true });

		await waitUntil(
			() => localStorage.state.saveHistory?.length === 1,
			"Popup screenshot did not finish.",
		);
		assert.deepEqual(downloadCalls, [
			{
				url: "blob:popup-visible",
				filename: "Popup-Target-visible-screenshot.jpg",
				saveAs: true,
				conflictAction: "uniquify",
			},
		]);
		assert.equal(localStorage.state.saveHistory[0].format, "jpg");
		assert.equal(localStorage.state.saveHistory[0].screenshotMode, "visible");
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		if (originalCreateImageBitmap === undefined) {
			delete globalThis.createImageBitmap;
		} else {
			globalThis.createImageBitmap = originalCreateImageBitmap;
		}
		if (originalOffscreenCanvas === undefined) {
			delete globalThis.OffscreenCanvas;
		} else {
			globalThis.OffscreenCanvas = originalOffscreenCanvas;
		}
		delete globalThis.chrome;
	}
});

test("full-page PDF screenshot splits automatically into a single multi-page A4 PDF and copies path", async () => {
	let menuClickListener;
	const downloadCalls = [];
	const uploadedChunks = [];
	const copiedTexts = [];
	const createdTabs = [];
	const canvasSizes = [];
	const tab = {
		id: 88,
		windowId: 9,
		active: true,
		title: "Quarterly Report",
		url: "https://example.test/report",
	};
	const originalCreateImageBitmap = globalThis.createImageBitmap;
	const originalOffscreenCanvas = globalThis.OffscreenCanvas;
	const originalSetTimeout = globalThis.setTimeout;

	function makeTestJpeg(width, height) {
		return new Uint8Array([
			0xff, 0xd8,
			0xff, 0xc0, 0x00, 0x11, 0x08,
			(height >> 8) & 0xff, height & 0xff,
			(width >> 8) & 0xff, width & 0xff,
			0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
			0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00,
			0xff, 0xd9,
		]);
	}

	globalThis.setTimeout = (callback, delay, ...args) => {
		if (delay === 8000) {
			return 0;
		}
		return originalSetTimeout(callback, delay <= 550 ? 0 : delay, ...args);
	};
	globalThis.createImageBitmap = async () => ({
		width: 100,
		height: 150,
		close() {},
	});
	globalThis.OffscreenCanvas = class {
		constructor(width, height) {
			this.width = width;
			this.height = height;
			canvasSizes.push([width, height]);
		}
		getContext() {
			return {
				fillStyle: "",
				fillRect() {},
				drawImage() {},
			};
		}
		async convertToBlob(options) {
			assert.equal(options.type, "image/jpeg");
			return new Blob([makeTestJpeg(this.width, this.height)], { type: options.type });
		}
	};

	const localStorage = createStorageArea();
	const sessionStorage = createStorageArea();
	globalThis.chrome = {
		runtime: {
			onInstalled: { addListener() {} },
			onStartup: { addListener() {} },
			onMessage: { addListener() {} },
			getURL(resource) {
				return resource.startsWith("_locales/")
					? `data:application/json,${encodeURIComponent("{}")}`
					: `chrome-extension://test/${resource}`;
			},
			async getContexts() {
				return [{}];
			},
			async sendMessage(message) {
				if (message.type === "APPEND_BLOB_URL_CHUNK") {
					uploadedChunks.push(message.base64);
					return { ok: true };
				}
				if (message.type === "COMMIT_BLOB_URL") {
					return { ok: true, url: "blob:full-page-pdf" };
				}
				if (message.type === "WRITE_TEXT") {
					copiedTexts.push(message.text);
					return { ok: true };
				}
				if (message.type === "GET_OFFSCREEN_STATUS") {
					return { ok: true, activeOperations: 0, blobUrlCount: 0 };
				}
				return { ok: true };
			},
		},
		i18n: {
			getUILanguage: () => "en",
			getMessage: (key) => key,
		},
		contextMenus: {
			onClicked: {
				addListener(listener) {
					menuClickListener = listener;
				},
			},
		},
		downloads: {
			onChanged: { addListener() {} },
			async download(options) {
				downloadCalls.push(options);
				return 991;
			},
			async search() {
				return [
					{
						id: 991,
						state: "complete",
						filename: "C:\\Downloads\\Quarterly-Report-full-page-screenshot.pdf",
					},
				];
			},
			async cancel() {},
		},
		tabs: {
			async create(options) {
				createdTabs.push(options);
				return { id: 999 };
			},
			async query() {
				return [tab];
			},
			async captureVisibleTab() {
				return "data:image/png;base64,AA==";
			},
		},
		scripting: {
			async executeScript({ func, args }) {
				switch (func.name) {
					case "preparePageForScreenshot":
						return [
							{
								documentId: "doc-pdf",
								result: {
									recoveryToken: "tok-pdf",
									scrollTarget: "window",
									originalScrollX: 0,
									originalScrollY: 0,
									viewportWidth: 100,
									viewportHeight: 150,
									pageHeight: 350,
									maxScrollY: 200,
									devicePixelRatio: 1,
								},
							},
						];
					case "scrollPageForScreenshot":
						return [{ result: { scrollY: args[1] } }];
					case "isPagePreparedForScreenshot":
					case "restorePageAfterScreenshot":
						return [{ result: true }];
					default:
						throw new Error(`Unexpected script: ${func.name}`);
				}
			},
		},
		storage: {
			local: localStorage,
			session: sessionStorage,
			sync: createStorageArea({ localeOverride: "auto", copyPathAfterSave: true }),
			onChanged: { addListener() {} },
		},
		action: {
			async setTitle() {},
			async setBadgeText() {},
			async setBadgeBackgroundColor() {},
		},
		notifications: {
			async create(id) {
				return id;
			},
		},
		offscreen: {
			async createDocument() {},
			async closeDocument() {},
		},
	};

	try {
		await import(
			`../src/background/service-worker.js?full-page-pdf=${crypto.randomUUID()}`
		);
		menuClickListener(
			{ menuItemId: "screenshot:full-page:pdf", pageUrl: tab.url },
			tab,
		);
		await waitUntil(
			() => localStorage.state.saveHistory?.length === 1,
			"Full-page PDF screenshot did not complete.",
		);

		assert.equal(createdTabs.length, 0);
		// A4 page height for width 100 is round(100 * 297 / 210) = 141px -> 350px spans 3 A4 pages
		assert.deepEqual(canvasSizes, [
			[100, 141],
			[100, 141],
			[100, 141],
		]);
		assert.deepEqual(downloadCalls, [
			{
				url: "blob:full-page-pdf",
				filename: "Quarterly-Report-full-page-screenshot.pdf",
				saveAs: true,
				conflictAction: "uniquify",
			},
		]);
		const pdfBytes = Buffer.from(uploadedChunks.join(""), "base64");
		const pdfText = pdfBytes.toString("latin1");
		assert.ok(pdfText.startsWith("%PDF-1.4\n"));
		assert.match(pdfText, /\/Count 3/);
		assert.equal((pdfText.match(/\/MediaBox \[0 0 595\.28 841\.89\]/g) || []).length, 3);
		assert.equal(localStorage.state.saveHistory[0].format, "pdf");
		assert.deepEqual(copiedTexts, ["C:\\Downloads\\Quarterly-Report-full-page-screenshot.pdf"]);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		if (originalCreateImageBitmap === undefined) {
			delete globalThis.createImageBitmap;
		} else {
			globalThis.createImageBitmap = originalCreateImageBitmap;
		}
		if (originalOffscreenCanvas === undefined) {
			delete globalThis.OffscreenCanvas;
		} else {
			globalThis.OffscreenCanvas = originalOffscreenCanvas;
		}
		delete globalThis.chrome;
	}
});

test("image:pdf and screenshot:region:pdf save single-page image-size PDFs and release canvas before PDF assembly", async () => {
	let menuClickListener;
	const downloadCalls = [];
	const uploadedByCommit = [];
	let currentChunks = [];
	let bitmapCloseCount = 0;
	const tab = {
		id: 94,
		windowId: 11,
		active: true,
		title: "Diagram Page",
		url: "https://example.test/diagram",
	};
	const originalFetch = globalThis.fetch;
	const originalCreateImageBitmap = globalThis.createImageBitmap;
	const originalOffscreenCanvas = globalThis.OffscreenCanvas;
	const originalSetTimeout = globalThis.setTimeout;

	function makeTestJpeg(width, height) {
		return new Uint8Array([
			0xff, 0xd8,
			0xff, 0xc0, 0x00, 0x11, 0x08,
			(height >> 8) & 0xff, height & 0xff,
			(width >> 8) & 0xff, width & 0xff,
			0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
			0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00,
			0xff, 0xd9,
		]);
	}

	globalThis.setTimeout = (callback, delay, ...args) => {
		if (delay === 8000) {
			return 0;
		}
		return originalSetTimeout(callback, delay <= 550 ? 0 : delay, ...args);
	};
	globalThis.fetch = async (url) => {
		if (String(url).startsWith("data:application/json,")) {
			return originalFetch(url);
		}
		return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
			status: 200,
			headers: { "content-type": "image/png" },
		});
	};
	globalThis.createImageBitmap = async () => ({
		width: 400,
		height: 200,
		close() {
			bitmapCloseCount += 1;
		},
	});
	globalThis.OffscreenCanvas = class {
		constructor(width, height) {
			this.width = width;
			this.height = height;
		}
		getContext(_kind, options) {
			assert.deepEqual(options, { alpha: false });
			return {
				fillStyle: "",
				fillRect() {},
				drawImage() {},
			};
		}
		async convertToBlob(options) {
			assert.equal(options.type, "image/jpeg");
			return new Blob([makeTestJpeg(this.width, this.height)], { type: options.type });
		}
	};

	const localStorage = createStorageArea();
	const sessionStorage = createStorageArea();
	let nextDownloadId = 980;
	globalThis.chrome = {
		runtime: {
			onInstalled: { addListener() {} },
			onStartup: { addListener() {} },
			onMessage: { addListener() {} },
			getURL(resource) {
				return resource.startsWith("_locales/")
					? `data:application/json,${encodeURIComponent("{}")}`
					: `chrome-extension://test/${resource}`;
			},
			async getContexts() {
				return [{}];
			},
			async sendMessage(message) {
				if (message.type === "BEGIN_BLOB_URL") {
					currentChunks = [];
					assert.equal(message.mimeType, "application/pdf");
					return { ok: true };
				}
				if (message.type === "APPEND_BLOB_URL_CHUNK") {
					currentChunks.push(message.base64);
					return { ok: true };
				}
				if (message.type === "COMMIT_BLOB_URL") {
					uploadedByCommit.push(Buffer.from(currentChunks.join(""), "base64").toString("latin1"));
					return { ok: true, url: `blob:pdf-${uploadedByCommit.length}` };
				}
				if (message.type === "GET_OFFSCREEN_STATUS") {
					return { ok: true, activeOperations: 0, blobUrlCount: 0 };
				}
				return { ok: true };
			},
		},
		i18n: {
			getUILanguage: () => "en",
			getMessage: (key) => key,
		},
		contextMenus: {
			onClicked: {
				addListener(listener) {
					menuClickListener = listener;
				},
			},
		},
		downloads: {
			onChanged: { addListener() {} },
			async download(options) {
				const id = ++nextDownloadId;
				downloadCalls.push({ id, ...options });
				return id;
			},
			async search({ id }) {
				const match = downloadCalls.find((entry) => entry.id === id);
				return [{ id, state: "complete", filename: `C:\\Downloads\\${match.filename}` }];
			},
			async cancel() {},
		},
		tabs: {
			async query() {
				return [tab];
			},
			async captureVisibleTab() {
				return "data:image/png;base64,AA==";
			},
		},
		scripting: {
			async executeScript() {
				return [
					{
						result: {
							x: 10,
							y: 20,
							width: 100,
							height: 50,
							viewportWidth: 200,
							viewportHeight: 100,
						},
					},
				];
			},
		},
		storage: {
			local: localStorage,
			session: sessionStorage,
			sync: createStorageArea({ localeOverride: "auto", copyPathAfterSave: false }),
			onChanged: { addListener() {} },
		},
		action: {
			async setTitle() {},
			async setBadgeText() {},
			async setBadgeBackgroundColor() {},
		},
		notifications: {
			async create(id) {
				return id;
			},
		},
		offscreen: {
			async createDocument() {},
			async closeDocument() {},
		},
	};

	try {
		await import(
			`../src/background/service-worker.js?image-and-region-pdf=${crypto.randomUUID()}`
		);
		menuClickListener(
			{
				menuItemId: "image:pdf",
				srcUrl: "https://cdn.example.test/charts/arch.png",
				pageUrl: tab.url,
				frameId: 0,
			},
			tab,
		);
		await waitUntil(() => localStorage.state.saveHistory?.length === 1, "image:pdf did not complete.");

		menuClickListener(
			{
				menuItemId: "screenshot:region:pdf",
				pageUrl: tab.url,
			},
			tab,
		);
		await waitUntil(() => localStorage.state.saveHistory?.length === 2, "screenshot:region:pdf did not complete.");

		assert.equal(downloadCalls[0].filename, "arch.pdf");
		assert.match(uploadedByCommit[0], /\/Count 1/);
		assert.match(uploadedByCommit[0], /\/MediaBox \[0 0 300 150\]/);

		assert.equal(downloadCalls[1].filename, "Diagram-Page-selected-area-screenshot.pdf");
		assert.match(uploadedByCommit[1], /\/Count 1/);
		// Region 100x50 in 200x100 viewport on 400x200 bitmap -> 200x100 px -> 150x75 pt
		assert.match(uploadedByCommit[1], /\/MediaBox \[0 0 150 75\]/);
		assert.equal(bitmapCloseCount, 2);
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.setTimeout = originalSetTimeout;
		if (originalCreateImageBitmap === undefined) {
			delete globalThis.createImageBitmap;
		} else {
			globalThis.createImageBitmap = originalCreateImageBitmap;
		}
		if (originalOffscreenCanvas === undefined) {
			delete globalThis.OffscreenCanvas;
		} else {
			globalThis.OffscreenCanvas = originalOffscreenCanvas;
		}
		delete globalThis.chrome;
	}
});

test("full-page PDF screenshot saves captured A4 pages as a partial PDF when scrolling stalls", async () => {
	let menuClickListener;
	const downloadCalls = [];
	const uploadedChunks = [];
	const tab = {
		id: 95,
		windowId: 12,
		active: true,
		title: "Stalled Report",
		url: "https://example.test/stalled",
	};
	const originalCreateImageBitmap = globalThis.createImageBitmap;
	const originalOffscreenCanvas = globalThis.OffscreenCanvas;
	const originalSetTimeout = globalThis.setTimeout;

	function makeTestJpeg(width, height) {
		return new Uint8Array([
			0xff, 0xd8,
			0xff, 0xc0, 0x00, 0x11, 0x08,
			(height >> 8) & 0xff, height & 0xff,
			(width >> 8) & 0xff, width & 0xff,
			0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
			0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00,
			0xff, 0xd9,
		]);
	}

	globalThis.setTimeout = (callback, delay, ...args) => {
		if (delay === 8000) {
			return 0;
		}
		return originalSetTimeout(callback, delay <= 550 ? 0 : delay, ...args);
	};
	globalThis.createImageBitmap = async () => ({
		width: 100,
		height: 150,
		close() {},
	});
	globalThis.OffscreenCanvas = class {
		constructor(width, height) {
			this.width = width;
			this.height = height;
		}
		getContext() {
			return { fillStyle: "", fillRect() {}, drawImage() {} };
		}
		async convertToBlob(options) {
			return new Blob([makeTestJpeg(this.width, this.height)], { type: options.type });
		}
	};

	const localStorage = createStorageArea();
	const sessionStorage = createStorageArea();
	globalThis.chrome = {
		runtime: {
			onInstalled: { addListener() {} },
			onStartup: { addListener() {} },
			onMessage: { addListener() {} },
			getURL(resource) {
				return resource.startsWith("_locales/")
					? `data:application/json,${encodeURIComponent("{}")}`
					: `chrome-extension://test/${resource}`;
			},
			async getContexts() {
				return [{}];
			},
			async sendMessage(message) {
				if (message.type === "APPEND_BLOB_URL_CHUNK") {
					uploadedChunks.push(message.base64);
					return { ok: true };
				}
				if (message.type === "COMMIT_BLOB_URL") {
					return { ok: true, url: "blob:partial-pdf" };
				}
				if (message.type === "GET_OFFSCREEN_STATUS") {
					return { ok: true, activeOperations: 0, blobUrlCount: 0 };
				}
				return { ok: true };
			},
		},
		i18n: {
			getUILanguage: () => "en",
			getMessage: (key) => key,
		},
		contextMenus: {
			onClicked: {
				addListener(listener) {
					menuClickListener = listener;
				},
			},
		},
		downloads: {
			onChanged: { addListener() {} },
			async download(options) {
				downloadCalls.push(options);
				return 995;
			},
			async search() {
				return [
					{
						id: 995,
						state: "complete",
						filename: "C:\\Downloads\\Stalled-Report-full-page-screenshot-partial.pdf",
					},
				];
			},
			async cancel() {},
		},
		tabs: {
			async query() {
				return [tab];
			},
			async captureVisibleTab() {
				return "data:image/png;base64,AA==";
			},
		},
		scripting: {
			async executeScript({ func }) {
				switch (func.name) {
					case "preparePageForScreenshot":
						return [
							{
								documentId: "doc-stalled-pdf",
								result: {
									recoveryToken: "tok-stalled-pdf",
									scrollTarget: "window",
									originalScrollX: 0,
									originalScrollY: 0,
									viewportWidth: 100,
									viewportHeight: 150,
									pageHeight: 350,
									maxScrollY: 200,
									devicePixelRatio: 1,
								},
							},
						];
					case "scrollPageForScreenshot":
						// Always stay at scrollY=0 so the second frame stalls after 150px painted (1 full A4 page + 9px on page 2)
						return [{ result: { scrollY: 0 } }];
					case "isPagePreparedForScreenshot":
					case "restorePageAfterScreenshot":
						return [{ result: true }];
					default:
						throw new Error(`Unexpected script: ${func.name}`);
				}
			},
		},
		storage: {
			local: localStorage,
			session: sessionStorage,
			sync: createStorageArea({ localeOverride: "auto", copyPathAfterSave: false }),
			onChanged: { addListener() {} },
		},
		action: {
			async setTitle() {},
			async setBadgeText() {},
			async setBadgeBackgroundColor() {},
		},
		notifications: {
			async create(id) {
				return id;
			},
		},
		offscreen: {
			async createDocument() {},
			async closeDocument() {},
		},
	};

	try {
		await import(
			`../src/background/service-worker.js?partial-pdf=${crypto.randomUUID()}`
		);
		menuClickListener(
			{ menuItemId: "screenshot:full-page:pdf", pageUrl: tab.url },
			tab,
		);
		await waitUntil(
			() => localStorage.state.saveHistory?.length === 1,
			"Partial full-page PDF screenshot did not complete.",
		);

		assert.equal(downloadCalls[0].filename, "Stalled-Report-full-page-screenshot-partial.pdf");
		const pdfText = Buffer.from(uploadedChunks.join(""), "base64").toString("latin1");
		assert.match(pdfText, /\/Count 2/);
		assert.equal(localStorage.state.saveHistory[0].format, "pdf");
		assert.equal(localStorage.state.saveHistory[0].partialCapture, true);
		assert.equal(localStorage.state.saveHistory[0].partialReason, "scroll_stalled");
		assert.equal(localStorage.state.saveHistory[0].capturedHeight, 150);
		assert.equal(localStorage.state.saveHistory[0].totalHeight, 350);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
		if (originalCreateImageBitmap === undefined) {
			delete globalThis.createImageBitmap;
		} else {
			globalThis.createImageBitmap = originalCreateImageBitmap;
		}
		if (originalOffscreenCanvas === undefined) {
			delete globalThis.OffscreenCanvas;
		} else {
			globalThis.OffscreenCanvas = originalOffscreenCanvas;
		}
		delete globalThis.chrome;
	}
});
