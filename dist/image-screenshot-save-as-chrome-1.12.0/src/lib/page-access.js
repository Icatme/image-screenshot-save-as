const EXTENSION_GALLERY_HOSTS = new Set([
	"chromewebstore.google.com",
	"chrome.google.com",
]);

export function isExtensionGalleryUrl(value) {
	if (typeof value !== "string" || !value) {
		return false;
	}

	try {
		const url = new URL(value);
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			return false;
		}
		if (!EXTENSION_GALLERY_HOSTS.has(url.hostname.toLowerCase())) {
			return false;
		}

		return (
			url.hostname.toLowerCase() === "chromewebstore.google.com" ||
			url.pathname === "/webstore" ||
			url.pathname.startsWith("/webstore/")
		);
	} catch {
		return false;
	}
}

export function isAllowedFileSchemeAccess() {
	if (typeof chrome.extension?.isAllowedFileSchemeAccess !== "function") {
		return Promise.resolve(false);
	}

	return new Promise((resolve) => {
		try {
			chrome.extension.isAllowedFileSchemeAccess((allowed) => {
				resolve(Boolean(allowed));
			});
		} catch {
			resolve(false);
		}
	});
}

export function getTabScreenshotAccess(url, { fileAccessAllowed = false } = {}) {
	if (typeof url !== "string" || !url) {
		return {
			visible: false,
			region: false,
			fullPage: false,
			reasonKey: fileAccessAllowed
				? "popupUnsupportedPage"
				: "popupUnsupportedOrFilePage",
		};
	}

	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return {
			visible: false,
			region: false,
			fullPage: false,
			reasonKey: "popupUnsupportedPage",
		};
	}

	if (parsed.protocol === "http:" || parsed.protocol === "https:") {
		if (isExtensionGalleryUrl(url)) {
			return {
				visible: true,
				region: false,
				fullPage: false,
				reasonKey: "errorScreenshotScriptRestricted",
			};
		}

		return {
			visible: true,
			region: true,
			fullPage: true,
			reasonKey: "",
		};
	}

	if (parsed.protocol === "file:") {
		if (!fileAccessAllowed) {
			return {
				visible: false,
				region: false,
				fullPage: false,
				reasonKey: "errorFileUrlAccessRequired",
			};
		}

		return {
			visible: true,
			region: true,
			fullPage: true,
			reasonKey: "",
		};
	}

	return {
		visible: false,
		region: false,
		fullPage: false,
		reasonKey: "popupUnsupportedPage",
	};
}
