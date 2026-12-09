import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
	isGenericLinkText,
	type LinkEntry,
	messageLinksPage,
} from "./links.js";

const links = (count: number): LinkEntry[] =>
	Array.from({ length: count }, (_, index) => ({
		n: index + 1,
		text: `Link ${index + 1}`,
		url: `https://example.com/${index + 1}`,
	}));

test("a links page selects numbers in marker order and names unknown ones", () => {
	assert.deepEqual(
		messageLinksPage(links(3), { numbers: [3, 9, 1, 3], offset: 0 }),
		{
			linkCount: 3,
			links: [
				{ n: 1, text: "Link 1", url: "https://example.com/1" },
				{ n: 3, text: "Link 3", url: "https://example.com/3" },
			],
			unknownNumbers: [9],
			nextOffset: null,
		},
	);
	assert.deepEqual(messageLinksPage([], { offset: 0 }), {
		linkCount: 0,
		links: [],
		nextOffset: null,
	});
	assert.deepEqual(messageLinksPage([], { numbers: [1], offset: 0 }), {
		linkCount: 0,
		links: [],
		unknownNumbers: [1],
		nextOffset: null,
	});
});

test("a links page is bounded by count and size and resumes at nextOffset", () => {
	const all = links(150);
	const first = messageLinksPage(all, { offset: 0 });
	assert.equal(first.links.length, 100);
	assert.equal(first.nextOffset, 100);
	const second = messageLinksPage(all, { offset: 100 });
	assert.equal(second.links[0]?.n, 101);
	assert.equal(second.nextOffset, null);

	const wide = all.map((entry) => ({
		...entry,
		url: `${entry.url}?${"q".repeat(1_500)}`,
	}));
	let offset: number | null = 0;
	const seen: number[] = [];
	while (offset !== null) {
		const page = messageLinksPage(wide, { offset });
		assert.ok(Buffer.byteLength(JSON.stringify(page.links)) <= 32 * 1024);
		assert.ok(page.links.length > 0);
		seen.push(...page.links.map(({ n }) => n));
		offset = page.nextOffset;
	}
	assert.deepEqual(
		seen,
		all.map(({ n }) => n),
	);
});

test("over-long URLs are reported as left out and labels are cut", () => {
	const page = messageLinksPage(
		[
			{ n: 1, text: "x".repeat(300), url: "https://example.com/a" },
			{ n: 2, text: "Huge", url: `https://example.com/${"y".repeat(2_100)}` },
		],
		{ offset: 0 },
	);
	assert.equal(page.links[0]?.text.length, 200);
	assert.ok(page.links[0]?.text.endsWith("…"));
	assert.deepEqual(page.leftOut, [
		{ n: 2, text: "Huge", reason: "url_too_long", urlChars: 2_120 },
	]);
	assert.equal(page.links.length, 1);
});

test("generic link text is stock wording, a bare number or under three characters", () => {
	for (const text of [
		"here",
		"Click HERE!",
		"Read more »",
		"image",
		"42",
		"→",
		"Go",
	])
		assert.equal(isGenericLinkText(text), true, text);
	for (const text of [
		"Unsubscribe",
		"our privacy notice",
		"Order 42",
		"Yes please",
	])
		assert.equal(isGenericLinkText(text), false, text);
});
