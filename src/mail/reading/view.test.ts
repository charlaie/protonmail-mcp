import { strict as assert } from "node:assert";
import { test } from "node:test";
import { withoutInvisiblePadding } from "./view.js";

test("invisible preview padding is removed and meaningful marks are kept", () => {
	const padding = "\u034F \u200C \u00A0".repeat(200);
	assert.equal(
		withoutInvisiblePadding(`Preview line ${padding}\nBody`),
		"Preview line \nBody",
	);
	assert.equal(
		withoutInvisiblePadding(`Preview${padding}Body`),
		"Preview Body",
		"padding between words leaves one space",
	);
	assert.equal(withoutInvisiblePadding(padding), "");
	for (const kept of [
		"co\u00AD operate",
		"a\u034F\u200Cb",
		"family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
		"\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645",
		"plain text with   spaces",
	])
		assert.equal(withoutInvisiblePadding(kept), kept);
});

test("padding removal stays linear on a body-sized run", () => {
	const started = performance.now();
	const cleaned = withoutInvisiblePadding(
		`${" ".repeat(2_000_000)}${"\u200C ".repeat(2_000_000)}end`,
	);
	assert.ok(cleaned.endsWith("end"));
	assert.ok(performance.now() - started < 2_000);
});
