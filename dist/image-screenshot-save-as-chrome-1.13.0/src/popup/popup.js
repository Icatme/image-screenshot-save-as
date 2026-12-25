import { getTranslator } from "../lib/i18n.js";
import {
	getTabScreenshotAccess,
	isAllowedFileSchemeAccess,
} from "../lib/page-access.js";
import {
	DEFAULT_SETTINGS,
	getSettings,
	saveSettings,
} from "../lib/settings.js";

const FORMATS = [
	{ id: "png", title: "PNG" },
	{ id: "jpg", title: "JPG" },
	{ id: "webp", title: "WebP" },
	{ id: "pdf", title: "PDF" },
];

const SCREENSHOT_MODES = [
	{ id: "visible", titleKey: "menuScreenshotVisible" },
	{ id: "region", titleKey: "menuScreenshotRegion" },
	{ id: "full-page", titleKey: "menuScreenshotFullPage" },
];

let activeLocale = "en";
let translate = (messageName) => messageName;
let currentSettings = { ...DEFAULT_SETTINGS };
let currentTab = null;
let currentAccess = {
	visible: false,
	region: false,
	fullPage: false,
	reasonKey: "",
};
let otherFormatsExpanded = false;
let otherFormatButtons = [];
let screenshotSubmitting = false;
let settingsMutationQueue = Promise.resolve();
let activeSettingsMutations = 0;
let settingsRevision = 0;

const popupShell = document.getElementById("popup-shell");
const visibleButton = document.getElementById("screenshot-visible-button");
const regionButton = document.getElementById("screenshot-region-button");
const fullPageButton = document.getElementById("screenshot-full-page-button");
const visibleLabel = document.getElementById("screenshot-visible-label");
const regionLabel = document.getElementById("screenshot-region-label");
const fullPageLabel = document.getElementById("screenshot-full-page-label");
const otherFormatsButton = document.getElementById("other-formats-button");
const otherFormatsLabel = document.getElementById("other-formats-label");
const otherFormatsSubmenu = document.getElementById("other-formats-submenu");
const statusBanner = document.getElementById("status-banner");
const copyPathButton = document.getElementById("copy-path-after-save");
const copyPathLabel = document.getElementById("copy-path-after-save-label");
const silentSaveButton = document.getElementById("silent-save");
const silentSaveLabel = document.getElementById("silent-save-label");
const openHistoryButton = document.getElementById("open-history-button");
const openHistoryLabel = document.getElementById("open-history-label");
const openSettingsButton = document.getElementById("open-settings-button");
const openSettingsLabel = document.getElementById("open-settings-label");

void initialize();

async function initialize() {
	bindEventListeners();

	let settings = DEFAULT_SETTINGS;
	try {
		settings = await getSettings();
	} catch {
		settings = { ...DEFAULT_SETTINGS };
	}
	currentSettings = { ...settings };

	try {
		await setLocale(settings.localeOverride);
	} catch {
		localizeMenu();
	}

	applySettings(settings);
	await refreshCurrentTabState();
	popupShell.setAttribute("aria-busy", "false");
}

function bindEventListeners() {
	visibleButton.addEventListener("click", () => {
		void triggerScreenshot("visible", currentSettings.defaultScreenshotFormat);
	});

	regionButton.addEventListener("click", () => {
		void triggerScreenshot("region", currentSettings.defaultScreenshotFormat);
	});

	fullPageButton.addEventListener("click", () => {
		void triggerScreenshot("full-page", currentSettings.defaultScreenshotFormat);
	});

	otherFormatsButton.addEventListener("click", () => {
		setOtherFormatsExpanded(!otherFormatsExpanded);
	});

	copyPathButton.addEventListener("click", () => {
		const nextChecked = copyPathButton.getAttribute("aria-checked") !== "true";
		copyPathButton.setAttribute("aria-checked", String(nextChecked));
		void persistToggleSettings();
	});

	silentSaveButton.addEventListener("click", () => {
		const nextChecked =
			silentSaveButton.getAttribute("aria-checked") !== "true";
		silentSaveButton.setAttribute("aria-checked", String(nextChecked));
		void persistToggleSettings();
	});

	openHistoryButton.addEventListener("click", () => {
		void openHistoryPage();
	});

	openSettingsButton.addEventListener("click", () => {
		void openSettingsPage();
	});

	chrome.storage.onChanged?.addListener?.((changes, areaName) => {
		if (areaName !== "sync") {
			return;
		}
		void syncExternalSettings(changes);
	});
}

async function refreshCurrentTabState() {
	const [tabs, fileAccessAllowed] = await Promise.all([
		chrome.tabs
			.query({ active: true, currentWindow: true })
			.catch(() => []),
		isAllowedFileSchemeAccess(),
	]);

	currentTab = Array.isArray(tabs) ? tabs[0] || null : null;
	currentAccess = getTabScreenshotAccess(currentTab?.url || "", {
		fileAccessAllowed,
	});
	updateScreenshotButtons();

	if (currentAccess.reasonKey) {
		setStatusBanner(t(currentAccess.reasonKey), "info");
	} else {
		setStatusBanner("", "info");
	}
}

function isModeAllowed(mode) {
	if (mode === "visible") {
		return currentAccess.visible;
	}
	if (mode === "region") {
		return currentAccess.region;
	}
	return currentAccess.fullPage;
}

function updateScreenshotButtons() {
	const anyAllowed =
		currentAccess.visible || currentAccess.region || currentAccess.fullPage;
	visibleButton.disabled = screenshotSubmitting || !currentAccess.visible;
	regionButton.disabled = screenshotSubmitting || !currentAccess.region;
	fullPageButton.disabled = screenshotSubmitting || !currentAccess.fullPage;
	otherFormatsButton.disabled = screenshotSubmitting || !anyAllowed;
	if (!anyAllowed && otherFormatsExpanded) {
		setOtherFormatsExpanded(false);
	}
	for (const button of otherFormatButtons) {
		button.disabled =
			screenshotSubmitting || !isModeAllowed(button.dataset.mode);
	}
}

function setOtherFormatsExpanded(expanded) {
	otherFormatsExpanded = Boolean(expanded);
	otherFormatsButton.setAttribute("aria-expanded", String(otherFormatsExpanded));
	otherFormatsSubmenu.hidden = !otherFormatsExpanded;
}

function applySettings(settings) {
	currentSettings = { ...settings };
	copyPathButton.setAttribute(
		"aria-checked",
		String(Boolean(settings.copyPathAfterSave)),
	);
	silentSaveButton.setAttribute(
		"aria-checked",
		String(Boolean(settings.silentSave)),
	);
	renderScreenshotLabels();
	renderOtherFormatsSubmenu();
	updateScreenshotButtons();
}

async function syncExternalSettings(changes) {
	if (activeSettingsMutations > 0) {
		return;
	}
	const revision = settingsRevision;
	try {
		const latest = await getSettings();
		if (revision !== settingsRevision || activeSettingsMutations > 0) {
			return;
		}
		if (changes.localeOverride) {
			await setLocale(latest.localeOverride);
			if (revision !== settingsRevision || activeSettingsMutations > 0) {
				return;
			}
			if (currentAccess.reasonKey) {
				setStatusBanner(t(currentAccess.reasonKey), "info");
			}
		}
		applySettings(latest);
	} catch {
		// Keep current popup state if sync refresh fails.
	}
}

function persistToggleSettings() {
	const revision = ++settingsRevision;
	const copyPathAfterSave =
		copyPathButton.getAttribute("aria-checked") === "true";
	const silentSave = silentSaveButton.getAttribute("aria-checked") === "true";

	const operation = settingsMutationQueue
		.catch(() => {})
		.then(async () => {
			activeSettingsMutations += 1;
			try {
				const base = await getSettings().catch(() => currentSettings);
				const saved = await saveSettings({
					...base,
					copyPathAfterSave,
					silentSave,
				});
				if (revision === settingsRevision) {
					applySettings(saved);
					if (statusBanner.dataset.kind === "error") {
						if (currentAccess.reasonKey) {
							setStatusBanner(t(currentAccess.reasonKey), "info");
						} else {
							setStatusBanner("", "info");
						}
					}
				}
			} catch (error) {
				if (revision === settingsRevision) {
					applySettings(currentSettings);
					const detail = error instanceof Error ? error.message : "";
					setStatusBanner(
						detail
							? `${t("statusSettingsSaveFailed")} ${detail}`
							: t("statusSettingsSaveFailed"),
						"error",
					);
				}
			} finally {
				activeSettingsMutations -= 1;
			}
		});
	settingsMutationQueue = operation;
	return operation;
}

async function triggerScreenshot(mode, format) {
	if (screenshotSubmitting) {
		return;
	}
	screenshotSubmitting = true;
	updateScreenshotButtons();

	try {
		const [activeTab] = await chrome.tabs
			.query({ active: true, currentWindow: true })
			.catch(() => []);
		const targetTab = activeTab || currentTab;
		if (targetTab?.id == null || targetTab?.windowId == null) {
			throw new Error(t("errorScreenshotNoTab"));
		}

		const response = await chrome.runtime.sendMessage({
			type: "START_SCREENSHOT",
			mode,
			format,
			tabId: targetTab.id,
			windowId: targetTab.windowId,
		});
		if (!response?.ok) {
			throw new Error(response?.error || t("popupErrorStartScreenshot"));
		}

		window.close?.();
	} catch (error) {
		screenshotSubmitting = false;
		updateScreenshotButtons();
		const message =
			error instanceof Error && error.message
				? error.message
				: t("popupErrorStartScreenshot");
		setStatusBanner(message, "error");
	}
}

async function openHistoryPage() {
	const optionsBaseUrl = chrome.runtime.getURL("src/options/options.html");
	const historyUrl = `${optionsBaseUrl}#history`;

	try {
		const existingTabs = await chrome.tabs
			.query({ url: `${optionsBaseUrl}*` })
			.catch(() => []);
		const existingTab = Array.isArray(existingTabs) ? existingTabs[0] : null;
		if (existingTab?.id != null) {
			await chrome.tabs.update(existingTab.id, {
				url: historyUrl,
				active: true,
			});
			if (existingTab.windowId != null) {
				await chrome.windows
					?.update?.(existingTab.windowId, { focused: true })
					?.catch?.(() => {});
			}
			if (existingTab.url === historyUrl) {
				await chrome.runtime
					.sendMessage({ type: "OPEN_OPTIONS_HISTORY" })
					.catch(() => {});
			}
		} else {
			await chrome.tabs.create({ url: historyUrl });
		}
		window.close?.();
	} catch {
		await chrome.tabs.create({ url: historyUrl }).catch(() => {});
		window.close?.();
	}
}

async function openSettingsPage() {
	try {
		await chrome.runtime.openOptionsPage();
	} finally {
		window.close?.();
	}
}

async function setLocale(localeOverride) {
	const translator = await getTranslator(localeOverride);
	activeLocale = translator.locale;
	translate = translator.t;
	localizeMenu();
}

function localizeMenu() {
	document.documentElement.lang = String(activeLocale || "en").replace("_", "-");
	document.title = t("popupTitle");
	popupShell.setAttribute("aria-label", t("extName"));
	renderScreenshotLabels();
	otherFormatsLabel.textContent = t("menuScreenshotOtherFormats");
	renderOtherFormatsSubmenu();
	copyPathLabel.textContent = t("toggleCopyPathAfterSave");
	silentSaveLabel.textContent = t("toggleSilentSave");
	openHistoryLabel.textContent = t("dialogHistoryTitle");
	openSettingsLabel.textContent = t("optionsHeading");
}

function getDefaultFormat() {
	return (
		FORMATS.find(({ id }) => id === currentSettings.defaultScreenshotFormat) ||
		FORMATS[0]
	);
}

function renderScreenshotLabels() {
	const defaultFormat = getDefaultFormat();
	visibleLabel.textContent = t("menuScreenshotModeWithFormat", [
		t("menuScreenshotVisible"),
		defaultFormat.title,
	]);
	regionLabel.textContent = t("menuScreenshotModeWithFormat", [
		t("menuScreenshotRegion"),
		defaultFormat.title,
	]);
	fullPageLabel.textContent = t("menuScreenshotModeWithFormat", [
		t("menuScreenshotFullPage"),
		defaultFormat.title,
	]);
}

function renderOtherFormatsSubmenu() {
	const defaultFormat = getDefaultFormat();
	const otherFormats = FORMATS.filter(({ id }) => id !== defaultFormat.id);

	otherFormatsSubmenu.textContent = "";
	otherFormatButtons = [];

	for (const format of otherFormats) {
		const heading = document.createElement("div");
		heading.className = "submenu-heading";
		heading.textContent = format.title;
		otherFormatsSubmenu.append(heading);

		for (const mode of SCREENSHOT_MODES) {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "menu-item submenu-item";
			button.setAttribute("role", "menuitem");
			button.dataset.mode = mode.id;
			button.dataset.format = format.id;

			const gutter = document.createElement("span");
			gutter.className = "menu-gutter";
			gutter.setAttribute("aria-hidden", "true");

			const label = document.createElement("span");
			label.className = "menu-label";
			label.textContent = t(mode.titleKey);

			button.append(gutter, label);
			button.addEventListener("click", () => {
				void triggerScreenshot(mode.id, format.id);
			});

			otherFormatButtons.push(button);
			otherFormatsSubmenu.append(button);
		}
	}
}

function setStatusBanner(message, kind = "info") {
	statusBanner.dataset.kind = kind;
	statusBanner.setAttribute("role", kind === "error" ? "alert" : "status");
	statusBanner.setAttribute(
		"aria-live",
		kind === "error" ? "assertive" : "polite",
	);
	statusBanner.hidden = !message;
	statusBanner.textContent = message;
}

function t(messageName, substitutions) {
	return translate(messageName, substitutions) || messageName;
}
