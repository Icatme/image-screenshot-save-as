import assert from "node:assert/strict";
import test from "node:test";

import {
	getTabScreenshotAccess,
	isExtensionGalleryUrl,
} from "../src/lib/page-access.js";

test("current and legacy Chrome Web Store URLs are extension galleries", () => {
	assert.equal(
		isExtensionGalleryUrl("https://chromewebstore.google.com/detail/example/id"),
		true,
	);
	assert.equal(
		isExtensionGalleryUrl("https://chrome.google.com/webstore/detail/example/id"),
		true,
	);
});

test("ordinary Google and web pages are not extension galleries", () => {
	assert.equal(isExtensionGalleryUrl("https://chrome.google.com/"), false);
	assert.equal(isExtensionGalleryUrl("https://example.com/webstore/"), false);
	assert.equal(isExtensionGalleryUrl("not a URL"), false);
});

test("getTabScreenshotAccess classifies regular, gallery, file, and internal URLs", () => {
	assert.deepEqual(getTabScreenshotAccess("https://example.com/article"), {
		visible: true,
		region: true,
		fullPage: true,
		reasonKey: "",
	});
	assert.deepEqual(
		getTabScreenshotAccess("https://chromewebstore.google.com/detail/demo/id"),
		{
			visible: true,
			region: false,
			fullPage: false,
			reasonKey: "errorScreenshotScriptRestricted",
		},
	);
	assert.deepEqual(
		getTabScreenshotAccess("file:///C:/demo/page.html", {
			fileAccessAllowed: false,
		}),
		{
			visible: false,
			region: false,
			fullPage: false,
			reasonKey: "errorFileUrlAccessRequired",
		},
	);
	assert.deepEqual(
		getTabScreenshotAccess("file:///C:/demo/page.html", {
			fileAccessAllowed: true,
		}),
		{
			visible: true,
			region: true,
			fullPage: true,
			reasonKey: "",
		},
	);
	assert.deepEqual(
		getTabScreenshotAccess("chrome://extensions", { fileAccessAllowed: true }),
		{
			visible: false,
			region: false,
			fullPage: false,
			reasonKey: "popupUnsupportedPage",
		},
	);
	assert.deepEqual(
		getTabScreenshotAccess("", { fileAccessAllowed: false }),
		{
			visible: false,
			region: false,
			fullPage: false,
			reasonKey: "popupUnsupportedOrFilePage",
		},
	);
	assert.deepEqual(
		getTabScreenshotAccess("", { fileAccessAllowed: true }),
		{
			visible: false,
			region: false,
			fullPage: false,
			reasonKey: "popupUnsupportedPage",
		},
	);
});
