import {
	closeOffscreenDocumentIfIdle,
	copyTextToClipboard,
	createBlobUrl,
	revokeBlobUrl,
} from "../lib/clipboard.js";
import {
	buildDownloadPath,
	buildScreenshotDownloadPath,
} from "../lib/file-name.js";
import { createScreenshotDirectorySink, loadScreenshotDirectory } from "../lib/screenshot-directory.js";
import { getTranslator } from "../lib/i18n.js";
import {
	convertImageBlob,
	prepareOriginalImageBlob,
} from "../lib/image-convert.js";
import {
	IMAGE_ERROR_CODES,
	ImageProcessingError,
	getCanvasContextOptions,
	getImageEncodeOptions,
	prepareCanvasForEncoding,
} from "../lib/image-encoding.js";
import {
	MAX_PDF_IMAGE_BYTES,
	buildPdfBlobFromJpegPages,
	convertJpegBlobToPdfBlob,
} from "../lib/pdf-writer.js";
import {
	ensureFileSchemeAccess,
	getSourceImageBlob,
	readDataUrlBlob,
} from "../lib/image-source.js";
import {
	getTabScreenshotAccess,
	isAllowedFileSchemeAccess,
	isExtensionGalleryUrl,
} from "../lib/page-access.js";
import { getSettings, saveSettings } from "../lib/settings.js";
import {
	captureScreenshotFrames,
	ScreenshotPaginationRequired,
} from "../lib/screenshot-capture.js";
import {
	canCaptureSingleImage,
	getMaximumScreenshotEdge,
	MAX_SCREENSHOT_PIXELS,
} from "../lib/screenshot-pagination.js";
import {
	isPagePreparedForScreenshot,
	preparePageForScreenshot,
	restorePageAfterScreenshot,
	scrollPageForScreenshot,
} from "../lib/screenshot-page.js";
import {
	getScreenshotRegionPixels,
	selectScreenshotRegion,
} from "../lib/screenshot-region.js";
import {
	acquireScreenshotLease,
	releaseScreenshotLease,
	takeStaleScreenshotLease,
	updateScreenshotLease,
	waitForScreenshotCaptureSlot,
} from "../lib/capture-state.js";
import {
	appendActivity as storeActivity,
	appendSaveHistory as storeSaveHistory,
	clearSaveHistory,
	deletePendingDownload,
	getPendingDownload,
	listPendingDownloads,
	sanitizeSaveHistory,
	setPendingDownload,
} from "../lib/storage-state.js";

const ROOT_MENU_ID = "img-save-as";
const IMAGE_ORIGINAL_MENU_ID = "image:original";
const SCREENSHOT_MENU_ID = "page-screenshot-as";
const SCREENSHOT_OTHER_FORMATS_MENU_ID = "screenshot-other-formats";
const IMAGE_COPY_PATH_SEPARATOR_ID = "image:copy-path-separator";
const SCREENSHOT_COPY_PATH_SEPARATOR_ID = "screenshot:copy-path-separator";
const COPY_PATH_IMAGE_MENU_ID = "toggle:copy-path:image";
const COPY_PATH_PAGE_MENU_ID = "toggle:copy-path:page";
const PAGINATION_REQUEST_KEY = "screenshotPaginationRequest";
const PAGINATION_PAGE = "src/pagination/pagination.html";
const POPUP_PAGE = "src/popup/popup.html";
// Throttle between captureVisibleTab calls to avoid overwhelming the API and allow
// the page to settle after scrolling (Chrome's capture is not instantaneous).
const CAPTURE_INTERVAL_MS = 550;
const SCREENSHOT_RECOVERY_TIMEOUT_MS = 5 * 60 * 1000;
const SCREENSHOT_SELECTION_TIMEOUT_MS = 2 * 60 * 1000;
const PARTIAL_CAPTURE_REASONS = Object.freeze({
	SCROLL_STALLED: "scroll_stalled",
	TAB_CHANGED: "tab_changed",
	CAPTURE_FAILED: "capture_failed",
});
const WORKER_INSTANCE_ID = crypto.randomUUID();
const downloadProcessingQueues = new Map();
let activeLocaleOverride = null;
let translationRevision = 0;
let translate = (messageName, substitutions) => {
	return chrome.i18n?.getMessage(messageName, substitutions) || messageName;
};
let captureCallQueue = Promise.resolve();
let contextMenuUpdateQueue = Promise.resolve();
let badgeResetTimeoutId = null;
let runtimeReadyPromise = null;

class RecoverableScreenshotError extends Error {
	constructor(reason, message) {
		super(message);
		this.name = "RecoverableScreenshotError";
		this.partialReason = reason;
	}
}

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

chrome.runtime.onInstalled.addListener(() => {
	void initializeExtension().catch(reportBackgroundError);
});

chrome.runtime.onStartup.addListener(() => {
	void initializeStartup().catch(reportBackgroundError);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
	void handleMenuClick(info, tab).catch(reportBackgroundError);
});

chrome.downloads.onChanged.addListener((downloadDelta) => {
	void handleDownloadChanged(downloadDelta).catch(reportBackgroundError);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
	if (areaName !== "sync") {
		return;
	}

	if (changes.localeOverride || changes.defaultScreenshotFormat) {
		void ensureRuntimeReady()
			.then(createContextMenus)
			.catch(reportBackgroundError);
		return;
	}

	if (changes.copyPathAfterSave) {
		void ensureRuntimeReady()
			.then(() =>
				syncCopyPathContextMenus(Boolean(changes.copyPathAfterSave.newValue)),
			)
			.catch(reportBackgroundError);
	}
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
	if (message?.type === "START_SCREENSHOT") {
		void handlePopupScreenshotRequest(message, _sender)
			.then(() => sendResponse({ ok: true }))
			.catch((error) => sendResponse({ ok: false, error: getErrorMessage(error) }));
		return true;
	}
	if (message?.type === "GET_PAGED_SCREENSHOT_STATUS") {
		void getPagedScreenshotStatus(message, _sender)
			.then((request) => sendResponse({ ok: true, request }))
			.catch((error) => sendResponse({ ok: false, error: getErrorMessage(error) }));
		return true;
	}
	if (message?.type === "SAVE_PAGED_SCREENSHOT") {
		void savePagedScreenshot(message, _sender)
			.then((result) => sendResponse({ ok: true, ...result }))
			.catch((error) => sendResponse({ ok: false, error: getErrorMessage(error) }));
		return true;
	}

	if (message?.type === "CAN_REAP_BLOB_URL") {
		void canReapBlobUrl(message.url)
			.then((reap) => sendResponse({ ok: true, reap }))
			.catch((error) => {
				sendResponse({ ok: false, error: getErrorMessage(error) });
			});
		return true;
	}

	if (message?.type === "BLOB_URL_REAPED") {
		void acknowledgeReapedBlobUrl(message.url)
			.then(() => sendResponse({ ok: true }))
			.catch((error) => {
				sendResponse({ ok: false, error: getErrorMessage(error) });
			});
		return true;
	}

	if (message?.type === "CLEAR_SAVE_HISTORY") {
		void clearSaveHistory()
			.then(() => sendResponse({ ok: true }))
			.catch((error) => {
				sendResponse({ ok: false, error: getErrorMessage(error) });
			});
		return true;
	}

	return false;
});

void ensureRuntimeReady().catch(reportBackgroundError);

async function initializeExtension() {
	await sanitizeSaveHistory();
	await ensureRuntimeReady();
	await createContextMenus();
}

async function initializeStartup() {
	await ensureRuntimeReady();
	await createContextMenus();
}

function ensureRuntimeReady() {
	if (!runtimeReadyPromise) {
		runtimeReadyPromise = initializeRuntime().catch((error) => {
			runtimeReadyPromise = null;
			throw error;
		});
	}

	return runtimeReadyPromise;
}

async function initializeRuntime() {
	await setTrustedStorageAccess();
	await refreshTranslations();
	await recoverStaleScreenshotLease();
	await recoverInterruptedPagination();
	await recoverPendingDownloads().catch((error) => {
		console.error("Failed to recover pending downloads.", error);
	});
}

function createContextMenus() {
	const operation = contextMenuUpdateQueue
		.catch(() => {})
		.then(rebuildContextMenus);
	contextMenuUpdateQueue = operation;
	return operation;
}

async function rebuildContextMenus() {
	const settings = await getSettings();
	await refreshTranslations(settings);
	await chrome.contextMenus.removeAll();

	chrome.contextMenus.create({
		id: ROOT_MENU_ID,
		title: t("menuRoot"),
		contexts: ["image"],
	});

	for (const format of FORMATS) {
		chrome.contextMenus.create({
			id: buildImageMenuId(format.id),
			parentId: ROOT_MENU_ID,
			title: format.title,
			contexts: ["image"],
		});
	}

	chrome.contextMenus.create({
		id: IMAGE_ORIGINAL_MENU_ID,
		parentId: ROOT_MENU_ID,
		title: t("menuImageOriginal"),
		contexts: ["image"],
	});

	chrome.contextMenus.create({
		id: IMAGE_COPY_PATH_SEPARATOR_ID,
		parentId: ROOT_MENU_ID,
		type: "separator",
		contexts: ["image"],
	});

	chrome.contextMenus.create({
		id: COPY_PATH_IMAGE_MENU_ID,
		parentId: ROOT_MENU_ID,
		type: "checkbox",
		title: t("menuCopyPathAfterSave"),
		checked: settings.copyPathAfterSave,
		contexts: ["image"],
	});

	chrome.contextMenus.create({
		id: SCREENSHOT_MENU_ID,
		title: t("menuScreenshotRoot"),
		contexts: ["page"],
	});

	const defaultFormat =
		FORMATS.find((format) => format.id === settings.defaultScreenshotFormat) ||
		FORMATS[0];
	const otherFormats = FORMATS.filter(
		(format) => format.id !== defaultFormat.id,
	);

	for (const mode of SCREENSHOT_MODES) {
		chrome.contextMenus.create({
			id: buildScreenshotMenuId(mode.id, defaultFormat.id),
			parentId: SCREENSHOT_MENU_ID,
			title: t("menuScreenshotModeWithFormat", [
				t(mode.titleKey),
				defaultFormat.title,
			]),
			contexts: ["page"],
		});
	}

	chrome.contextMenus.create({
		id: SCREENSHOT_OTHER_FORMATS_MENU_ID,
		parentId: SCREENSHOT_MENU_ID,
		title: t("menuScreenshotOtherFormats"),
		contexts: ["page"],
	});

	for (const format of otherFormats) {
		const formatMenuId = `screenshot-other-format:${format.id}`;
		chrome.contextMenus.create({
			id: formatMenuId,
			parentId: SCREENSHOT_OTHER_FORMATS_MENU_ID,
			title: format.title,
			contexts: ["page"],
		});

		for (const mode of SCREENSHOT_MODES) {
			chrome.contextMenus.create({
				id: buildScreenshotMenuId(mode.id, format.id),
				parentId: formatMenuId,
				title: t(mode.titleKey),
				contexts: ["page"],
			});
		}
	}

	chrome.contextMenus.create({
		id: SCREENSHOT_COPY_PATH_SEPARATOR_ID,
		parentId: SCREENSHOT_MENU_ID,
		type: "separator",
		contexts: ["page"],
	});

	chrome.contextMenus.create({
		id: COPY_PATH_PAGE_MENU_ID,
		parentId: SCREENSHOT_MENU_ID,
		type: "checkbox",
		title: t("menuCopyPathAfterSave"),
		checked: settings.copyPathAfterSave,
		contexts: ["page"],
	});
}

function syncCopyPathContextMenus(checked) {
	const operation = contextMenuUpdateQueue
		.catch(() => {})
		.then(async () => {
			if (typeof chrome.contextMenus?.update !== "function") {
				return;
			}
			const results = await Promise.allSettled([
				chrome.contextMenus.update(COPY_PATH_IMAGE_MENU_ID, { checked }),
				chrome.contextMenus.update(COPY_PATH_PAGE_MENU_ID, { checked }),
			]);
			if (
				results.some((result) => result.status === "rejected") &&
				typeof chrome.contextMenus?.removeAll === "function" &&
				typeof chrome.contextMenus?.create === "function"
			) {
				await rebuildContextMenus();
			}
		});
	contextMenuUpdateQueue = operation;
	return operation;
}

async function handleMenuClick(info, tab) {
	await ensureRuntimeReady();
	await refreshTranslations();
	const command = parseMenuId(info.menuItemId);
	if (!command) {
		return;
	}

	if (command.kind === "toggle-copy-path") {
		await handleCopyPathToggle(info);
		return;
	}

	if (command.kind === "screenshot") {
		await handleScreenshotMenuClick(command, info, tab);
		return;
	}

	await handleImageMenuClick(command, info, tab);
}

async function handleCopyPathToggle(info) {
	const settings = await getSettings();
	const nextChecked =
		typeof info.checked === "boolean"
			? info.checked
			: !settings.copyPathAfterSave;
	const saved = await saveSettings({
		...settings,
		copyPathAfterSave: nextChecked,
	});
	await syncCopyPathContextMenus(saved.copyPathAfterSave);
}

async function handleImageMenuClick(command, info, tab) {
	if (!info.srcUrl) {
		await notify(
			t("notifySaveFailedTitle"),
			t("notifySaveFailedNoImageUrl"),
			"error",
		);
		return;
	}
	const pageUrl = info.pageUrl || tab?.url;

	try {
		const settings = await getSettings();
		await refreshTranslations(settings);
		const action = settings.copyPathAfterSave ? "copy-path" : "save";
		const sourceBlob = await getSourceImageBlob(
			info.srcUrl,
			tab?.id,
			info.frameId,
			pageUrl,
			t,
		);
		const output =
			command.format === "original"
				? await prepareOriginalImageBlob(sourceBlob, info.srcUrl)
				: {
						...(await convertImageBlob(sourceBlob, command.format, settings)),
						format: command.format,
					};
		const downloadPath = buildDownloadPath({
			srcUrl: info.srcUrl,
			pageTitle: tab?.title ?? "",
			format: output.format,
		});
		const downloadResult = await downloadBlob(
			output.blob,
			downloadPath,
			settings.silentSave,
		);
		const downloadId = downloadResult.downloadId;

		await queuePendingDownload(downloadId, {
			historyId: crypto.randomUUID(),
			action,
			format: output.format,
			requestedPath: downloadPath,
			objectUrl: downloadResult.objectUrl,
			createdAt: new Date().toISOString(),
		});

		await processPendingDownload(downloadId);
	} catch (error) {
		await notify(t("notifySaveFailedTitle"), getErrorMessage(error), "error");
	}
}

async function handleScreenshotMenuClick(command, info, tab) {
	if (tab?.id == null || tab?.windowId == null) {
		await notify(
			t("notifySaveFailedTitle"),
			t("errorScreenshotNoTab"),
			"error",
		);
		return;
	}
	const pageUrl = info.pageUrl || tab.url;

	try {
		await ensureFileSchemeAccess(pageUrl, t);
	} catch (error) {
		await notify(t("notifySaveFailedTitle"), getErrorMessage(error), "error");
		return;
	}
	const requiresPageScript =
		command.mode === "region" || command.mode === "full-page";
	if (requiresPageScript && isExtensionGalleryUrl(pageUrl)) {
		await notify(
			t("notifySaveFailedTitle"),
			t("errorScreenshotScriptRestricted"),
			"error",
		);
		return;
	}

	const lease = {
		workerId: WORKER_INSTANCE_ID,
		tabId: tab.id,
		windowId: tab.windowId,
		tabUrl: pageUrl || "",
		startedAt: new Date().toISOString(),
		pageState: null,
	};
	const leaseResult = await acquireScreenshotLease(lease);
	if (!leaseResult.acquired) {
		await notify(
			t("notifySaveFailedTitle"),
			t("errorScreenshotAlreadyRunning"),
			"error",
		);
		return;
	}

	await executeLeasedScreenshot(command, tab, pageUrl, leaseResult);
}

async function handlePopupScreenshotRequest(message, sender) {
	await ensureRuntimeReady();
	await refreshTranslations();
	if (
		sender?.url?.split("#")[0]?.split("?")[0] !==
		chrome.runtime.getURL(POPUP_PAGE)
	) {
		throw new Error(t("popupErrorStartScreenshot"));
	}

	const mode = SCREENSHOT_MODES.find(({ id }) => id === message?.mode)?.id;
	const format = FORMATS.find(({ id }) => id === message?.format)?.id;
	if (!mode || !format) {
		throw new Error(t("popupErrorStartScreenshot"));
	}

	const tab = await resolvePopupScreenshotTab(message);
	if (tab?.id == null || tab?.windowId == null) {
		throw new Error(t("errorScreenshotNoTab"));
	}

	const pageUrl = tab.url || "";
	const fileAccessAllowed = await isAllowedFileSchemeAccess();
	const access = getTabScreenshotAccess(pageUrl, { fileAccessAllowed });
	const modeAllowed =
		mode === "visible"
			? access.visible
			: mode === "region"
				? access.region
				: access.fullPage;
	if (!modeAllowed) {
		throw new Error(t(access.reasonKey || "popupUnsupportedPage"));
	}

	const lease = {
		workerId: WORKER_INSTANCE_ID,
		tabId: tab.id,
		windowId: tab.windowId,
		tabUrl: pageUrl,
		startedAt: new Date().toISOString(),
		pageState: null,
	};
	const leaseResult = await acquireScreenshotLease(lease);
	if (!leaseResult.acquired) {
		throw new Error(t("errorScreenshotAlreadyRunning"));
	}

	void executeLeasedScreenshot(
		{ kind: "screenshot", mode, format },
		tab,
		pageUrl,
		leaseResult,
	).catch(reportBackgroundError);
}

async function resolvePopupScreenshotTab(message) {
	if (Number.isInteger(message?.tabId)) {
		const tab = await chrome.tabs.get(message.tabId).catch(() => null);
		if (
			tab?.id != null &&
			tab?.windowId != null &&
			tab.active !== false &&
			(!Number.isInteger(message.windowId) || tab.windowId === message.windowId)
		) {
			return tab;
		}
	}

	if (Number.isInteger(message?.windowId)) {
		const [activeInWindow] = await chrome.tabs.query({
			active: true,
			windowId: message.windowId,
		});
		if (activeInWindow) {
			return activeInWindow;
		}
	}

	const [activeTab] = await chrome.tabs.query({
		active: true,
		lastFocusedWindow: true,
	});
	return activeTab || null;
}

async function executeLeasedScreenshot(command, tab, pageUrl, leaseResult) {
	if (leaseResult.previousLease) {
		await restoreScreenshotLease(leaseResult.previousLease);
	}

	let action = "save";
	try {
		const settings = await getSettings();
		await refreshTranslations(settings);
		action = settings.copyPathAfterSave ? "copy-path" : "save";
		let sourceBlob;
		let partialCapture = false;
		let partialReason = "";
		let capturedHeight = 0;
		let totalHeight = 0;
		if (command.mode === "full-page") {
			const captureResult = await captureFullPageScreenshotBlob(
				tab,
				command.format,
				settings,
			);
			sourceBlob = captureResult.blob;
			partialCapture = captureResult.partial;
			partialReason = captureResult.partialReason;
			capturedHeight = captureResult.capturedHeight;
			totalHeight = captureResult.totalHeight;
		} else if (command.mode === "region") {
			sourceBlob = await captureRegionScreenshotBlob(
				tab,
				command.format,
				settings,
			);
		} else {
			sourceBlob = await captureVisibleScreenshotBlob(
				tab,
				command.format,
				settings,
			);
		}

		if (!sourceBlob) {
			return;
		}
		const downloadPath = buildScreenshotDownloadPath({
			pageTitle: tab.title ?? "",
			pageUrl: pageUrl ?? "",
			mode: command.mode,
			format: command.format,
			partial: partialCapture,
		});
		const downloadResult = await downloadBlob(
			sourceBlob,
			downloadPath,
			settings.silentSave,
		);
		const downloadId = downloadResult.downloadId;

		await queuePendingDownload(downloadId, {
			historyId: crypto.randomUUID(),
			action,
			captureType: "screenshot",
			screenshotMode: command.mode,
			partialCapture,
			partialReason,
			capturedHeight,
			totalHeight,
			format: command.format,
			requestedPath: downloadPath,
			objectUrl: downloadResult.objectUrl,
			createdAt: new Date().toISOString(),
		});

		await processPendingDownload(downloadId);
	} catch (error) {
		if (error instanceof ScreenshotPaginationRequired) {
			await releaseScreenshotLease(WORKER_INSTANCE_ID);
			await openScreenshotPagination(tab, { ...command, action }, error);
		} else {
			await notify(t("notifySaveFailedTitle"), getErrorMessage(error), "error");
		}
	} finally {
		await releaseScreenshotLease(WORKER_INSTANCE_ID);
	}
}

async function handleDownloadChanged(downloadDelta) {
	if (!downloadDelta.state?.current) {
		return;
	}
	await ensureRuntimeReady();

	if (downloadDelta.state.current === "complete") {
		await processPendingDownload(downloadDelta.id);
		return;
	}

	if (downloadDelta.state.current === "interrupted") {
		await processInterruptedDownload(downloadDelta.id);
	}
}

async function openScreenshotPagination(tab, command, dimensions) {
	const request = {
		id: crypto.randomUUID(),
		tab: { id: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title },
		documentId: dimensions.documentId,
		width: dimensions.width,
		height: dimensions.height,
		format: command.format,
		action: command.action,
		status: "choosing",
		createdAt: new Date().toISOString(),
	};
	let chooserId = null;
	try {
		await chrome.storage.session.set({ [PAGINATION_REQUEST_KEY]: request });
		const chooser = await chrome.tabs.create({
			url: "about:blank", active: false, windowId: tab.windowId,
		});
		chooserId = chooser.id;
		await chrome.storage.session.set({ [PAGINATION_REQUEST_KEY]: { ...request, chooserTabId: chooser.id } });
		// Bind the sender before its script can request status from the worker.
		await chrome.tabs.update(chooser.id, {
			url: chrome.runtime.getURL(`${PAGINATION_PAGE}#${request.id}`), active: true,
		});
	} catch (error) {
		if (chooserId != null) {
			await chrome.tabs.remove(chooserId).catch(() => {});
		}
		const current = await chrome.storage.session.get(PAGINATION_REQUEST_KEY).catch(() => ({}));
		if (current[PAGINATION_REQUEST_KEY]?.id === request.id) {
			await chrome.storage.session.remove(PAGINATION_REQUEST_KEY).catch(() => {});
		}
		throw error;
	}
}

async function savePagedScreenshot(message, sender) {
	await ensureRuntimeReady();
	await refreshTranslations();
	const stored = await chrome.storage.session.get(PAGINATION_REQUEST_KEY);
	const request = stored[PAGINATION_REQUEST_KEY];
	if (!request || request.id !== message.requestId || request.status !== "choosing" || !request.documentId
		|| sender?.url?.split("#")[0] !== chrome.runtime.getURL(PAGINATION_PAGE)
		|| sender?.tab?.id !== request.chooserTabId
		|| !["longest", "a4"].includes(message.mode)) {
		throw new Error(t("paginationExpired"));
	}
	const tab = await chrome.tabs.get(request.tab.id).catch(() => null);
	if (!tab || tab.url !== request.tab.url || tab.windowId !== request.tab.windowId) {
		throw new Error(t("errorScreenshotTabChanged"));
	}
	const directory = await loadScreenshotDirectory();
	if (!directory || await directory.queryPermission({ mode: "readwrite" }) !== "granted") {
		throw new Error(t("paginationDirectoryPermission"));
	}
	const leaseResult = await acquireScreenshotLease({
		workerId: WORKER_INSTANCE_ID, tabId: tab.id, windowId: tab.windowId,
		tabUrl: tab.url, startedAt: new Date().toISOString(), pageState: null,
	});
	if (!leaseResult.acquired) throw new Error(t("errorScreenshotAlreadyRunning"));
	let savedCount = 0;
	let lastHistory;
	let progress;
	try {
		if (leaseResult.previousLease) await restoreScreenshotLease(leaseResult.previousLease);
		const current = (await chrome.storage.session.get(PAGINATION_REQUEST_KEY))[PAGINATION_REQUEST_KEY];
		if (current?.id !== request.id || current.status !== "choosing") {
			throw new Error(t("paginationExpired"));
		}
		progress = { ...request, status: "capturing", workerId: WORKER_INSTANCE_ID,
			savedCount: 0, directoryName: directory.name, pendingFilename: "", lastHistory: null };
		await chrome.storage.session.set({ [PAGINATION_REQUEST_KEY]: progress });
		const settings = await getSettings();
		const filename = buildScreenshotDownloadPath({
			pageTitle: tab.title, pageUrl: tab.url, mode: "full-page", format: request.format,
		});
		const sink = await createScreenshotDirectorySink({ directory, filename });
		await chrome.tabs.update(tab.id, { active: true });
		const result = await captureFullPageScreenshotBlob(tab, request.format, settings, {
			pageMode: message.mode,
			documentId: request.documentId,
			onPage: async (page) => {
				progress = { ...progress, pendingFilename: sink.pageFilename(page) };
				await chrome.storage.session.set({ [PAGINATION_REQUEST_KEY]: progress });
				const name = await sink.savePage(page);
				savedCount += 1;
				lastHistory = {
					id: `${request.id}-${page.index}`, status: "completed", action: "save",
					format: request.format, requestedPath: `${directory.name}/${name}`, finalPath: "",
					captureType: "screenshot", screenshotMode: "full-page",
					partialCapture: page.partial, partialReason: page.partialReason,
					capturedHeight: page.capturedHeight, totalHeight: page.totalHeight,
					createdAt: request.createdAt, finishedAt: new Date().toISOString(),
				};
				progress = { ...progress, savedCount, lastHistory, pendingFilename: "" };
				await chrome.storage.session.set({ [PAGINATION_REQUEST_KEY]: progress });
				await storeSaveHistory(lastHistory);
			},
		});
		if (result.partial && lastHistory) {
			await storeSaveHistory({ ...lastHistory, partialCapture: true,
				partialReason: result.partialReason, capturedHeight: result.capturedHeight, totalHeight: result.totalHeight });
		}
		// A worker stopping during feedback must not turn a finished export into
		// an interrupted capture on the next startup.
		progress = { ...progress, status: "completed", partial: result.partial };
		await chrome.storage.session.set({ [PAGINATION_REQUEST_KEY]: progress });
		await notify(
			t(result.partial ? "notifyPartialScreenshotSavedTitle" : "notifyScreenshotSavedTitle"),
			t(result.partial ? "paginationSavedPartial" : "paginationSaved", [String(savedCount), directory.name]),
			result.partial ? "warning" : "success",
		).catch((notifyError) => {
			console.error(notifyError);
		});
		return { ...result, savedCount, directoryName: directory.name };
	} catch (error) {
		const message = t("paginationFailed", [String(savedCount), getErrorMessage(error)]);
		await notify(t("notifySaveFailedTitle"), message, "error").catch((notifyError) => {
			console.error(notifyError);
		});
		throw new Error(message, { cause: error });
	} finally {
		await releaseScreenshotLease(WORKER_INSTANCE_ID);
		const current = await chrome.storage.session.get(PAGINATION_REQUEST_KEY);
		if (current[PAGINATION_REQUEST_KEY]?.id === request.id) {
			await chrome.storage.session.remove(PAGINATION_REQUEST_KEY);
		}
	}
}

async function getPagedScreenshotStatus(message, sender) {
	await ensureRuntimeReady();
	const request = (await chrome.storage.session.get(PAGINATION_REQUEST_KEY))[PAGINATION_REQUEST_KEY];
	if (!request || request.id !== message.requestId
		|| sender?.url?.split("#")[0] !== chrome.runtime.getURL(PAGINATION_PAGE)
		|| sender?.tab?.id !== request.chooserTabId) {
		throw new Error(t("paginationExpired"));
	}
	return request;
}

async function recoverInterruptedPagination() {
	let request = (await chrome.storage.session.get(PAGINATION_REQUEST_KEY))[PAGINATION_REQUEST_KEY];
	if (!request || request.workerId === WORKER_INSTANCE_ID) return;
	if (request.status === "capturing") {
		request = { ...request, status: "interrupted", finishedAt: new Date().toISOString() };
		await chrome.storage.session.set({ [PAGINATION_REQUEST_KEY]: request });
	}
	if (request.status !== "interrupted" || request.interruptionReported) return;
	if (request.lastHistory) {
		await storeSaveHistory({ ...request.lastHistory, partialCapture: true,
			partialReason: PARTIAL_CAPTURE_REASONS.CAPTURE_FAILED });
	}
	let message = t("paginationInterrupted", [String(request.savedCount || 0), request.directoryName || ""]);
	if (request.pendingFilename) {
		message += ` ${t("paginationUnconfirmedPage", request.pendingFilename)}`;
	}
	await notify(t("notifySaveFailedTitle"), message, "warning", `${request.id}-interrupted`);
	const current = (await chrome.storage.session.get(PAGINATION_REQUEST_KEY))[PAGINATION_REQUEST_KEY];
	if (current?.id === request.id && current.status === "interrupted") {
		await chrome.storage.session.set({ [PAGINATION_REQUEST_KEY]: { ...current, interruptionReported: true } });
	}
}

function buildImageMenuId(format) {
	return `image:${format}`;
}

function buildScreenshotMenuId(mode, format) {
	return `screenshot:${mode}:${format}`;
}

function parseMenuId(menuItemId) {
	if (typeof menuItemId !== "string") {
		return null;
	}

	if (
		menuItemId === COPY_PATH_IMAGE_MENU_ID ||
		menuItemId === COPY_PATH_PAGE_MENU_ID
	) {
		return {
			kind: "toggle-copy-path",
		};
	}

	if (menuItemId === IMAGE_ORIGINAL_MENU_ID) {
		return {
			kind: "image",
			format: "original",
		};
	}

	const parts = menuItemId.split(":");
	if (parts.length === 2 && parts[0] === "image") {
		if (!FORMATS.some(({ id }) => id === parts[1])) {
			return null;
		}
		return {
			kind: "image",
			format: parts[1],
		};
	}

	if (parts.length === 3 && parts[0] === "screenshot") {
		if (
			!SCREENSHOT_MODES.some(({ id }) => id === parts[1]) ||
			!FORMATS.some(({ id }) => id === parts[2])
		) {
			return null;
		}
		return {
			kind: "screenshot",
			mode: parts[1],
			format: parts[2],
		};
	}

	return null;
}

async function captureVisibleScreenshotBlob(tab, format, settings) {
	const dataUrl = await captureVisibleTabDataUrl(tab);
	const sourceBlob = await readDataUrlBlob(dataUrl, t);
	const converted = await convertImageBlob(sourceBlob, format, settings);
	return converted.blob;
}

async function captureRegionScreenshotBlob(tab, format, settings) {
	const region = await executeTabFunction(tab.id, selectScreenshotRegion, [
		{ instruction: t("screenshotRegionInstruction") },
		SCREENSHOT_SELECTION_TIMEOUT_MS,
	]);
	if (!region || region.cancelled) {
		return null;
	}

	const dataUrl = await captureVisibleTabDataUrl(tab);
	let bitmap = await createImageBitmap(await readDataUrlBlob(dataUrl, t));

	let canvas = null;
	try {
		const source = getScreenshotRegionPixels(
			region,
			bitmap.width,
			bitmap.height,
		);
		if (!source) {
			throw new Error(t("errorScreenshotEmpty"));
		}

		validateScreenshotSize(source.width, source.height, format);
		canvas = new OffscreenCanvas(source.width, source.height);
		const context = canvas.getContext("2d", getCanvasContextOptions(format));
		if (!context) {
			throw new Error(t("errorCanvasUnavailable"));
		}

		prepareCanvasForEncoding(
			context,
			format,
			source.width,
			source.height,
		);
		context.drawImage(
			bitmap,
			source.x,
			source.y,
			source.width,
			source.height,
			0,
			0,
			source.width,
			source.height,
		);

		const encodeOptions = getImageEncodeOptions(format, settings);
		const encodedBlob = await canvas.convertToBlob(encodeOptions);
		if (!encodedBlob?.size || encodedBlob.type !== encodeOptions.type) {
			throw new Error(t("errorImageEncodeFailed"));
		}
		canvas.width = 0;
		canvas.height = 0;
		canvas = null;
		bitmap.close();
		bitmap = null;

		if (format === "pdf") {
			return await convertJpegBlobToPdfBlob(encodedBlob, {
				width: source.width,
				height: source.height,
				pageMode: "image-size",
			});
		}
		return encodedBlob;
	} finally {
		if (canvas) {
			canvas.width = 0;
			canvas.height = 0;
		}
		if (bitmap) {
			bitmap.close();
		}
	}
}

async function captureFullPageScreenshotBlob(tab, format, settings, options = {}) {
	let pageState = null;
	try {
		const prepared = await executeTabFunctionWithMetadata(
			tab.id, preparePageForScreenshot, [SCREENSHOT_RECOVERY_TIMEOUT_MS], options.documentId || "",
		);
		pageState = prepared?.result
			? { ...prepared.result, documentId: prepared.documentId || "" }
			: null;
		await updateScreenshotLease(WORKER_INSTANCE_ID, { pageState });
		if (!pageState?.viewportWidth || !pageState?.viewportHeight || !pageState?.pageHeight) {
			throw new Error(t("errorScreenshotMetricsUnavailable"));
		}
		const width = Math.ceil(pageState.viewportWidth * pageState.devicePixelRatio);
		const height = Math.ceil(pageState.pageHeight * pageState.devicePixelRatio);
		const isFullPagePdf = format === "pdf" && !options.pageMode && !options.onPage;
		if (!options.pageMode && !isFullPagePdf && !canCaptureSingleImage(width, height, format)) {
			throw new ScreenshotPaginationRequired(width, height, format);
		}
		let blob;
		const pdfPages = [];
		let pdfImageBytes = 0;
		const result = await captureScreenshotFrames({
			pageState, format, settings,
			mode: options.pageMode || (isFullPagePdf ? "a4" : "single"),
			classifyCaptureError: getPartialCaptureReason,
			messages: {
				scrollStalled: t("errorScreenshotScrollStalled"),
				viewportChanged: t("errorScreenshotViewportChanged"),
			},
			scroll: async (requestedScrollY) => {
				const state = await executeTabFunction(
					tab.id, scrollPageForScreenshot, [pageState, requestedScrollY], pageState.documentId,
				);
				ensureScreenshotDocumentUnchanged(state);
				return state;
			},
			capture: async () => {
				const dataUrl = await captureVisibleTabDataUrl(tab);
				await ensureScreenshotPageCurrent(tab.id, pageState);
				return createImageBitmap(await readDataUrlBlob(dataUrl, t));
			},
			onPage: options.onPage || (isFullPagePdf
				? async (page) => {
					const jpegBytes = new Uint8Array(await page.blob.arrayBuffer());
					pdfImageBytes += jpegBytes.byteLength;
					if (pdfImageBytes > MAX_PDF_IMAGE_BYTES) {
						throw new ImageProcessingError(
							IMAGE_ERROR_CODES.IMAGE_TOO_LARGE,
							"PDF payload exceeds the maximum safe size.",
						);
					}
					pdfPages.push({
						jpegBytes,
						width: page.width,
						height: page.height,
						pageMode: "a4",
					});
				}
				: async (page) => { blob = page.blob; }),
		});
		if (isFullPagePdf) {
			blob = buildPdfBlobFromJpegPages(pdfPages);
		}
		return { ...result, blob };
	} catch (error) {
		if (error instanceof ScreenshotPaginationRequired) {
			error.documentId = pageState?.documentId || "";
		}
		throw error;
	} finally {
		if (pageState) {
			await executeTabFunction(
				tab.id, restorePageAfterScreenshot, [pageState], pageState.documentId,
			).catch(() => {});
		}
	}
}

function getPartialCaptureReason(error) {
	if (error instanceof RecoverableScreenshotError) {
		return error.partialReason;
	}

	if (
		error instanceof ImageProcessingError ||
		error instanceof TypeError ||
		error instanceof ReferenceError ||
		error instanceof SyntaxError ||
		error instanceof RangeError
	) {
		return "";
	}

	return PARTIAL_CAPTURE_REASONS.CAPTURE_FAILED;
}

async function recoverStaleScreenshotLease() {
	const staleLease = await takeStaleScreenshotLease(WORKER_INSTANCE_ID);
	if (staleLease) {
		await restoreScreenshotLease(staleLease);
	}
}

async function restoreScreenshotLease(lease) {
	if (!Number.isInteger(lease?.tabId) || !lease?.pageState) {
		return;
	}

	const tab = await chrome.tabs.get(lease.tabId).catch(() => null);
	if (!tab || (lease.tabUrl && tab.url !== lease.tabUrl)) {
		return;
	}

	await executeTabFunction(
		lease.tabId,
		restorePageAfterScreenshot,
		[lease.pageState],
		lease.pageState.documentId,
	).catch(() => {});
}

async function executeTabFunction(tabId, func, args = [], documentId = "") {
	const result = await executeTabFunctionWithMetadata(
		tabId,
		func,
		args,
		documentId,
	);
	return result?.result;
}

async function executeTabFunctionWithMetadata(
	tabId,
	func,
	args = [],
	documentId = "",
) {
	const target = { tabId };
	if (documentId) {
		target.documentIds = [documentId];
	}
	const [result] = await chrome.scripting.executeScript({
		target,
		func,
		args,
	});

	return result;
}

function captureVisibleTabDataUrl(tab) {
	const operation = captureCallQueue.catch(() => {}).then(async () => {
		await ensureTabStillActive(tab);
		await waitForScreenshotCaptureSlot(CAPTURE_INTERVAL_MS);
		await ensureTabStillActive(tab);
		const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
			format: "png",
		});
		await ensureTabStillActive(tab);
		return dataUrl;
	});
	captureCallQueue = operation;
	return operation;
}

async function ensureTabStillActive(tab) {
	const [activeTab] = await chrome.tabs.query({
		active: true,
		windowId: tab.windowId,
	});

	if (activeTab?.id !== tab.id || (tab.url && activeTab.url !== tab.url)) {
		throw new RecoverableScreenshotError(
			PARTIAL_CAPTURE_REASONS.TAB_CHANGED,
			t("errorScreenshotTabChanged"),
		);
	}
}

function ensureScreenshotDocumentUnchanged(scrollState) {
	if (scrollState?.documentChanged) {
		throw new RecoverableScreenshotError(
			PARTIAL_CAPTURE_REASONS.TAB_CHANGED,
			t("errorScreenshotTabChanged"),
		);
	}
}

async function ensureScreenshotPageCurrent(tabId, pageState) {
	let isCurrent = false;
	try {
		isCurrent = await executeTabFunction(
			tabId,
			isPagePreparedForScreenshot,
			[pageState],
			pageState.documentId,
		);
	} catch {
		isCurrent = false;
	}

	if (!isCurrent) {
		throw new RecoverableScreenshotError(
			PARTIAL_CAPTURE_REASONS.TAB_CHANGED,
			t("errorScreenshotTabChanged"),
		);
	}
}

function validateScreenshotSize(width, height, format) {
	if (!width || !height) {
		throw new Error(t("errorScreenshotEmpty"));
	}

	const maxEdge = getMaximumScreenshotEdge(format);
	if (width > maxEdge || height > maxEdge) {
		throw new Error(
			t("errorScreenshotTooLargeEdge", String(maxEdge)),
		);
	}

	if (width * height > MAX_SCREENSHOT_PIXELS) {
		throw new Error(t("errorScreenshotTooLargePixels"));
	}
}

async function downloadBlob(blob, filename, silentSave) {
	const objectUrl = await createBlobUrl(blob);

	try {
		const downloadId = await startDownload(objectUrl, filename, !silentSave);

		if (!Number.isInteger(downloadId)) {
			throw new Error(t("errorDownloadStartFailed"));
		}

		return {
			downloadId,
			objectUrl,
		};
	} catch (error) {
		await revokeBlobUrl(objectUrl).catch((revokeError) => {
			console.error("Failed to revoke blob URL after download error.", revokeError);
		});
		throw new Error(t("errorDownloadStartFailed"), { cause: error });
	}
}

function startDownload(objectUrl, filename, saveAs) {
	return chrome.downloads.download({
		url: objectUrl,
		filename,
		saveAs,
		conflictAction: "uniquify",
	});
}

async function queuePendingDownload(downloadId, payload) {
	try {
		await setPendingDownload(downloadId, payload);
	} catch (error) {
		await chrome.downloads.cancel(downloadId).catch(() => {});
		await revokePendingObjectUrl(payload);
		throw error;
	}
}

async function getDownloadItem(downloadId) {
	const [downloadItem] = await chrome.downloads.search({ id: downloadId });
	return downloadItem;
}

async function recoverPendingDownloads() {
	const pendingDownloads = await listPendingDownloads();

	for (const { downloadId, payload } of pendingDownloads) {
		try {
			if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
				await deletePendingDownload(downloadId);
				continue;
			}

			if (payload.cleanupOnly) {
				await processPendingDownload(downloadId);
				continue;
			}

			const downloadItem = await getDownloadItem(downloadId);
			if (
				downloadItem?.state === "complete" ||
				downloadItem?.state === "interrupted"
			) {
				await processPendingDownload(downloadId);
				continue;
			}

			if (!downloadItem) {
				await interruptPendingDownload(downloadId, payload);
			}
		} catch (error) {
			console.error(`Failed to recover pending download ${downloadId}.`, error);
		}
	}
}

function processPendingDownload(downloadId) {
	const key = String(downloadId);
	const previous = downloadProcessingQueues.get(key) || Promise.resolve();
	const current = previous
		.catch(() => {})
		.then(() => processDownloadFinalState(downloadId));
	const tracked = current.finally(() => {
		if (downloadProcessingQueues.get(key) === tracked) {
			downloadProcessingQueues.delete(key);
		}
	});
	downloadProcessingQueues.set(key, tracked);
	return tracked;
}

function processInterruptedDownload(downloadId) {
	return processPendingDownload(downloadId);
}

async function processDownloadFinalState(downloadId) {
	const pending = await getPendingDownload(downloadId);
	if (!pending) {
		return;
	}
	if (pending.cleanupOnly) {
		await finalizePendingCleanup(downloadId, pending);
		return;
	}

	const downloadItem = await getDownloadItem(downloadId);
	if (downloadItem?.state === "complete") {
		await completePendingDownload(downloadId, pending, downloadItem);
		return;
	}

	if (downloadItem?.state === "interrupted") {
		await interruptPendingDownload(downloadId, pending);
	}
}

async function completePendingDownload(downloadId, pending, downloadItem) {
	let copiedPath = false;
	let errorMessage = "";
	const finalPath = downloadItem.filename || "";

	if (pending.action === "copy-path") {
		try {
			if (!finalPath) {
				throw new Error(t("errorMissingFinalPath"));
			}

			await copyTextToClipboard(finalPath);
			copiedPath = true;
		} catch (error) {
			errorMessage = getErrorMessage(error);
		}
	}

	await storeSaveHistory({
		id: pending.historyId || `download-${downloadId}`,
		status: "completed",
		action: pending.action,
		format: pending.format,
		requestedPath: pending.requestedPath,
		finalPath,
		copiedPath,
		error: errorMessage,
		captureType: pending.captureType || "image",
		screenshotMode: pending.screenshotMode || "",
		partialCapture: Boolean(pending.partialCapture),
		partialReason: pending.partialReason,
		capturedHeight: pending.capturedHeight,
		totalHeight: pending.totalHeight,
		createdAt: pending.createdAt,
		finishedAt: new Date().toISOString(),
	});

	const savedTitle =
		pending.captureType === "screenshot"
			? t("notifyScreenshotSavedTitle")
			: t("notifyImageSavedTitle");
	const savedMessage =
		pending.captureType === "screenshot"
			? t("notifyScreenshotSavedMessage", labelForFormat(pending.format))
				: t("notifyImageSavedMessage", labelForFormat(pending.format));
	const activityId = `download-${pending.historyId || downloadId}`;

	if (pending.partialCapture && pending.action === "copy-path" && copiedPath) {
		await notify(
			t("notifyPartialScreenshotSavedTitle"),
			t(
				"notifyPartialScreenshotSavedAndCopiedMessage",
				labelForFormat(pending.format),
			),
			"warning",
			activityId,
		);
	} else if (
		pending.partialCapture &&
		pending.action === "copy-path" &&
		errorMessage
	) {
		await notify(
			t("notifyPartialScreenshotSavedTitle"),
			t("notifyPartialScreenshotSavedCopyFailedMessage", [
				labelForFormat(pending.format),
				errorMessage,
			]),
			"error",
			activityId,
		);
	} else if (pending.partialCapture) {
		await notify(
			t("notifyPartialScreenshotSavedTitle"),
			t("notifyPartialScreenshotSavedMessage", labelForFormat(pending.format)),
			"warning",
			activityId,
		);
	} else if (pending.action === "copy-path" && copiedPath) {
		await notify(
			t("notifySavedAndCopiedTitle"),
			t("notifySavedAndCopiedMessage", labelForFormat(pending.format)),
			"success",
			activityId,
		);
	} else if (pending.action === "copy-path" && errorMessage) {
		await notify(
			savedTitle,
			t("notifySavedCopyFailedMessage", [
				labelForFormat(pending.format),
				errorMessage,
			]),
			"error",
			activityId,
		);
	} else {
		await notify(savedTitle, savedMessage, "success", activityId);
	}

	await finalizePendingCleanup(downloadId, pending);
}

async function interruptPendingDownload(downloadId, pending) {
	await storeSaveHistory({
		id: pending.historyId || `download-${downloadId}`,
		status: "interrupted",
		action: pending.action,
		format: pending.format,
		requestedPath: pending.requestedPath,
		finalPath: "",
		copiedPath: false,
		error: t("errorDownloadInterrupted"),
		captureType: pending.captureType || "image",
		screenshotMode: pending.screenshotMode || "",
		partialCapture: false,
		partialReason: "",
		capturedHeight: 0,
		totalHeight: 0,
		createdAt: pending.createdAt,
		finishedAt: new Date().toISOString(),
	});

	await notify(
		t("notifySaveFailedTitle"),
		t("notifyInterruptedMessage"),
		"error",
		`download-${pending.historyId || downloadId}`,
	);

	await finalizePendingCleanup(downloadId, pending);
}

async function revokePendingObjectUrl(pending) {
	if (!pending?.objectUrl) {
		return true;
	}

	try {
		await revokeBlobUrl(pending.objectUrl);
		return true;
	} catch (error) {
		console.error("Failed to revoke a pending download blob URL.", error);
		return false;
	}
}

async function finalizePendingCleanup(downloadId, pending) {
	const cleanupPending = {
		...(pending && typeof pending === "object" ? pending : {}),
		cleanupOnly: true,
	};

	if (!pending?.cleanupOnly) {
		await setPendingDownload(downloadId, cleanupPending);
	}

	if (await revokePendingObjectUrl(cleanupPending)) {
		await deletePendingDownload(downloadId);
	}
}

async function acknowledgeReapedBlobUrl(objectUrl) {
	try {
		if (typeof objectUrl !== "string" || !objectUrl) {
			return;
		}

		const pendingDownloads = await listPendingDownloads();
		for (const { downloadId, payload } of pendingDownloads) {
			if (payload?.cleanupOnly && payload.objectUrl === objectUrl) {
				await deletePendingDownload(downloadId);
			}
		}
	} finally {
		await closeOffscreenDocumentIfIdle().catch(() => {});
	}
}

async function canReapBlobUrl(objectUrl) {
	if (typeof objectUrl !== "string" || !objectUrl) {
		return false;
	}

	const matches = (await listPendingDownloads()).filter(
		({ payload }) => payload?.objectUrl === objectUrl,
	);
	return (
		matches.length > 0 && matches.every(({ payload }) => payload.cleanupOnly)
	);
}

function labelForFormat(format) {
	const normalizedFormat = typeof format === "string" ? format : "";
	return (
		FORMATS.find((item) => item.id === normalizedFormat)?.title ||
		normalizedFormat.toUpperCase() ||
		"IMAGE"
	);
}

async function notify(
	title,
	message,
	status = "success",
	activityId = crypto.randomUUID(),
) {
	await storeActivity({
		id: activityId,
		title,
		message,
		status,
		createdAt: new Date().toISOString(),
	});

	const badgeFeedback = {
		error: { color: "#b42318", text: "ERR" },
		warning: { color: "#a15c00", text: "PART" },
		success: { color: "#1d6f42", text: "OK" },
	}[status] || { color: "#1d6f42", text: "OK" };
	const feedbackResults = await Promise.allSettled([
		chrome.action.setBadgeBackgroundColor({
			color: badgeFeedback.color,
		}),
		chrome.action.setBadgeText({
			text: badgeFeedback.text,
		}),
		chrome.action.setTitle({
			title: `${title}\n${message}`,
		}),
		chrome.notifications.create(activityId, {
			type: "basic",
			iconUrl: chrome.runtime.getURL("assets/icons/icon-128.png"),
			title,
			message,
		}),
	]);
	for (const result of feedbackResults) {
		if (result.status === "rejected") {
			console.error(result.reason);
		}
	}

	clearTimeout(badgeResetTimeoutId);
	badgeResetTimeoutId = setTimeout(() => {
		void Promise.allSettled([
			chrome.action.setBadgeText({ text: "" }),
			chrome.action.setTitle({ title: t("extActionTitle") }),
		]);
	}, 8000);
}

function getErrorMessage(error) {
	const localizedImageErrorKey = {
		[IMAGE_ERROR_CODES.UNSUPPORTED_FORMAT]: "errorUnsupportedImageFormat",
		[IMAGE_ERROR_CODES.SOURCE_TOO_LARGE]: "errorSourceImageTooLarge",
		[IMAGE_ERROR_CODES.IMAGE_DECODE_FAILED]: "errorImageDecodeFailed",
		[IMAGE_ERROR_CODES.IMAGE_EMPTY]: "errorImageEmpty",
		[IMAGE_ERROR_CODES.IMAGE_TOO_LARGE]: "errorImageDimensionsTooLarge",
		[IMAGE_ERROR_CODES.CANVAS_UNAVAILABLE]: "errorCanvasUnavailable",
		[IMAGE_ERROR_CODES.IMAGE_ENCODE_FAILED]: "errorImageEncodeFailed",
	}[error?.code];
	if (localizedImageErrorKey) {
		return t(localizedImageErrorKey);
	}

	if (error instanceof Error && error.message) {
		return error.message;
	}

	if (typeof error === "string") {
		return error;
	}

	return t("errorUnknown");
}

function t(messageName, substitutions) {
	return translate(messageName, substitutions) || messageName;
}

async function refreshTranslations(settings) {
	const nextSettings = settings || (await getSettings());
	if (nextSettings.localeOverride === activeLocaleOverride) {
		return;
	}

	const revision = ++translationRevision;
	const translator = await getTranslator(nextSettings.localeOverride);
	if (revision !== translationRevision) {
		return;
	}
	activeLocaleOverride = nextSettings.localeOverride;
	translate = translator.t;

	await Promise.all([
		chrome.action.setTitle({
			title: t("extActionTitle"),
		}),
		chrome.action.setBadgeText({ text: "" }),
	]);
}

async function setTrustedStorageAccess() {
	await Promise.all([
		chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
		chrome.storage.sync.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
	]);
}

async function reportBackgroundError(error) {
	console.error(error);
	try {
		await notify(t("notifySaveFailedTitle"), getErrorMessage(error), "error");
	} catch (notificationError) {
		console.error(notificationError);
	}
}
