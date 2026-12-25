import assert from "node:assert/strict";
import test from "node:test";

async function waitUntil(predicate, message = "Popup state did not settle") {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error(message);
		}
		await new Promise(setImmediate);
	}
}

async function withPopup(
	scenario,
	{
		sync = {},
		activeTab = {
			id: 11,
			windowId: 2,
			url: "https://example.test/article",
			title: "Article",
		},
		existingOptionsTabs = [],
		fileAccessAllowed = false,
		sendMessageHandler = async () => ({ ok: true }),
	} = {},
) {
	const elements = new Map();
	function createElement(tagOrId = "div") {
		const node = {
			id: tagOrId,
			tagName: tagOrId,
			type: "",
			className: "",
			disabled: false,
			hidden:
				tagOrId === "status-banner" || tagOrId === "other-formats-submenu",
			_textContent: "",
			children: [],
			dataset: {},
			attributes: {},
			listeners: {},
			get textContent() {
				return this._textContent;
			},
			set textContent(value) {
				this._textContent = String(value);
				if (value === "") {
					this.children = [];
				}
			},
			addEventListener(type, callback) {
				this.listeners[type] = callback;
			},
			setAttribute(name, value) {
				this.attributes[name] = String(value);
			},
			getAttribute(name) {
				return this.attributes[name] ?? null;
			},
			append(...items) {
				this.children.push(...items);
			},
		};
		return node;
	}
	const get = (id) => {
		if (!elements.has(id)) {
			elements.set(id, createElement(id));
		}
		return elements.get(id);
	};

	let stored = {
		jpgQuality: 0.92,
		webpQuality: 0.92,
		silentSave: false,
		copyPathAfterSave: true,
		defaultScreenshotFormat: "png",
		localeOverride: "auto",
		...sync,
	};
	const writes = [];
	const sentMessages = [];
	const createdTabs = [];
	const updatedTabs = [];
	const focusedWindows = [];
	let openOptionsCalls = 0;
	let windowClosed = false;
	const storageListeners = [];
	const catalog = {
		extName: { message: "Image & Screenshot Save As" },
		popupTitle: { message: "Image & Screenshot Save As" },
		menuScreenshotModeWithFormat: {
			message: "$MODE$ ($FORMAT$)",
			placeholders: {
				mode: { content: "$1" },
				format: { content: "$2" },
			},
		},
		menuScreenshotOtherFormats: { message: "Other formats" },
		menuScreenshotVisible: { message: "Visible Page" },
		menuScreenshotRegion: { message: "Select Area" },
		menuScreenshotFullPage: { message: "Full Page" },
		toggleCopyPathAfterSave: { message: "Copy file path after saving" },
		toggleSilentSave: { message: "Enable silent save" },
		dialogHistoryTitle: { message: "Save History" },
		optionsHeading: { message: "Settings" },
		popupUnsupportedPage: {
			message: "Screenshots are not available on this page.",
		},
		popupUnsupportedOrFilePage: {
			message: "Screenshots unavailable or file access disabled.",
		},
		errorScreenshotScriptRestricted: {
			message: "Restricted on Chrome Web Store.",
		},
		errorFileUrlAccessRequired: { message: "File URL access required." },
		popupErrorStartScreenshot: { message: "Unable to start screenshot." },
		statusSettingsSaveFailed: { message: "Settings could not be saved." },
	};

	const globals = {
		document: {
			title: "",
			documentElement: { lang: "" },
			getElementById: get,
			createElement,
		},
		window: {
			close() {
				windowClosed = true;
			},
		},
		chrome: {
			runtime: {
				getURL(resource) {
					return resource.startsWith("_locales/")
						? `data:application/json,${encodeURIComponent(JSON.stringify(catalog))}`
						: `chrome-extension://test/${resource}`;
				},
				async openOptionsPage() {
					openOptionsCalls += 1;
				},
				async sendMessage(message) {
					sentMessages.push(message);
					return sendMessageHandler(message);
				},
			},
			i18n: {
				getUILanguage: () => "en",
			},
			extension: {
				isAllowedFileSchemeAccess(callback) {
					callback(fileAccessAllowed);
				},
			},
			tabs: {
				async query(queryInfo) {
					if (queryInfo.url) {
						return existingOptionsTabs;
					}
					return activeTab ? [activeTab] : [];
				},
				async create(options) {
					createdTabs.push(options);
					return { id: 99, ...options };
				},
				async update(tabId, options) {
					updatedTabs.push({ tabId, options });
					return { id: tabId, ...options };
				},
			},
			windows: {
				async update(windowId, options) {
					focusedWindows.push({ windowId, options });
				},
			},
			storage: {
				sync: {
					async get() {
						return { ...stored };
					},
					async set(value) {
						writes.push({ ...value });
						stored = { ...value };
					},
				},
				onChanged: {
					addListener(listener) {
						storageListeners.push(listener);
					},
				},
			},
		},
	};

	const originals = new Map(
		Object.keys(globals).map((key) => [
			key,
			Object.getOwnPropertyDescriptor(globalThis, key),
		]),
	);
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}

	try {
		await import(`../src/popup/popup.js?test=${crypto.randomUUID()}`);
		await waitUntil(
			() => get("popup-shell").attributes["aria-busy"] === "false",
		);
		await scenario({
			get,
			writes,
			sentMessages,
			createdTabs,
			updatedTabs,
			focusedWindows,
			get stored() {
				return stored;
			},
			get openOptionsCalls() {
				return openOptionsCalls;
			},
			get windowClosed() {
				return windowClosed;
			},
			fire(id, type) {
				return get(id).listeners[type]?.();
			},
		});
	} finally {
		for (const [key, descriptor] of originals) {
			if (descriptor) {
				Object.defineProperty(globalThis, key, descriptor);
			} else {
				delete globalThis[key];
			}
		}
	}
}

test("popup promotes default screenshot format and expands other formats submenu", async () => {
	await withPopup(
		async (state) => {
			assert.equal(
				state.get("screenshot-visible-label").textContent,
				"Visible Page (WebP)",
			);
			assert.equal(
				state.get("screenshot-full-page-label").textContent,
				"Full Page (WebP)",
			);
			assert.equal(state.get("other-formats-submenu").hidden, true);
			assert.equal(state.get("status-banner").hidden, true);

			state.fire("other-formats-button", "click");
			assert.equal(state.get("other-formats-submenu").hidden, false);
			assert.equal(
				state.get("other-formats-button").getAttribute("aria-expanded"),
				"true",
			);

			const submenuButtons = state
				.get("other-formats-submenu")
				.children.filter((child) => child.tagName === "button");
			assert.equal(submenuButtons.length, 9);
			assert.ok(
				submenuButtons.some(
					(button) =>
						button.dataset.format === "pdf" &&
						button.dataset.mode === "full-page",
				),
			);
			const jpgFullPage = submenuButtons.find(
				(button) =>
					button.dataset.format === "jpg" &&
					button.dataset.mode === "full-page",
			);
			assert.ok(jpgFullPage);

			jpgFullPage.listeners.click();
			await waitUntil(() => state.windowClosed);

			assert.deepEqual(state.sentMessages, [
				{
					type: "START_SCREENSHOT",
					mode: "full-page",
					format: "jpg",
					tabId: 11,
					windowId: 2,
				},
			]);
			assert.equal(state.stored.defaultScreenshotFormat, "webp");
		},
		{ sync: { defaultScreenshotFormat: "webp" } },
	);
});

test("popup shows inline error and re-enables buttons when starting screenshot fails", async () => {
	await withPopup(
		async (state) => {
			state.fire("screenshot-region-button", "click");
			await waitUntil(() => !state.get("status-banner").hidden);

			assert.equal(state.windowClosed, false);
			assert.equal(state.get("status-banner").dataset.kind, "error");
			assert.equal(state.get("status-banner").textContent, "Already running");
			assert.equal(state.get("screenshot-region-button").disabled, false);
		},
		{
			sendMessageHandler: async () => ({
				ok: false,
				error: "Already running",
			}),
		},
	);
});

test("popup restricts region and full-page on Chrome Web Store while keeping visible enabled", async () => {
	await withPopup(
		async (state) => {
			assert.equal(state.get("screenshot-visible-button").disabled, false);
			assert.equal(state.get("screenshot-region-button").disabled, true);
			assert.equal(state.get("screenshot-full-page-button").disabled, true);
			assert.equal(state.get("other-formats-button").disabled, false);
			const submenuButtons = state
				.get("other-formats-submenu")
				.children.filter((child) => child.tagName === "button");
			for (const button of submenuButtons) {
				assert.equal(button.disabled, button.dataset.mode !== "visible");
			}
			assert.equal(state.get("status-banner").hidden, false);
			assert.equal(
				state.get("status-banner").textContent,
				"Restricted on Chrome Web Store.",
			);
		},
		{
			activeTab: {
				id: 12,
				windowId: 2,
				url: "https://chromewebstore.google.com/detail/demo/id",
				title: "Chrome Web Store",
			},
		},
	);
});

test("popup disables all screenshot actions on browser internal pages", async () => {
	await withPopup(
		async (state) => {
			assert.equal(state.get("screenshot-visible-button").disabled, true);
			assert.equal(state.get("screenshot-region-button").disabled, true);
			assert.equal(state.get("screenshot-full-page-button").disabled, true);
			assert.equal(state.get("other-formats-button").disabled, true);
			assert.equal(state.get("status-banner").hidden, false);
			assert.equal(
				state.get("status-banner").textContent,
				"Screenshots are not available on this page.",
			);
		},
		{
			activeTab: {
				id: 13,
				windowId: 2,
				url: "chrome://extensions",
				title: "Extensions",
			},
			fileAccessAllowed: true,
		},
	);
});

test("popup checkable items persist copyPathAfterSave and silentSave to sync storage", async () => {
	await withPopup(async (state) => {
		assert.equal(
			state.get("copy-path-after-save").getAttribute("aria-checked"),
			"true",
		);
		assert.equal(
			state.get("silent-save").getAttribute("aria-checked"),
			"false",
		);

		state.fire("copy-path-after-save", "click");
		state.fire("silent-save", "click");

		await waitUntil(() => state.writes.length === 2);
		assert.equal(state.stored.copyPathAfterSave, false);
		assert.equal(state.stored.silentSave, true);
	});
});

test("popup navigation entries open history and settings pages", async () => {
	await withPopup(async (state) => {
		state.fire("open-history-button", "click");
		await waitUntil(() => state.windowClosed);
		assert.deepEqual(state.createdTabs, [
			{ url: "chrome-extension://test/src/options/options.html#history" },
		]);
	});

	await withPopup(
		async (state) => {
			state.fire("open-history-button", "click");
			await waitUntil(() => state.windowClosed);
			assert.deepEqual(state.updatedTabs, [
				{
					tabId: 44,
					options: {
						url: "chrome-extension://test/src/options/options.html#history",
						active: true,
					},
				},
			]);
			assert.deepEqual(state.focusedWindows, [
				{ windowId: 7, options: { focused: true } },
			]);
		},
		{
			existingOptionsTabs: [
				{
					id: 44,
					windowId: 7,
					url: "chrome-extension://test/src/options/options.html",
				},
			],
		},
	);

	await withPopup(async (state) => {
		state.fire("open-settings-button", "click");
		await waitUntil(() => state.windowClosed);
		assert.equal(state.openOptionsCalls, 1);
	});
});
