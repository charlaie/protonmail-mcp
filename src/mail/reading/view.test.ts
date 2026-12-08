import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
	boundedMessage,
	pageText,
	readerText,
	withoutInvisiblePadding,
} from "./view.js";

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

test("lines holding only invisible marks are dropped", () => {
	assert.equal(
		withoutInvisiblePadding("First\n\u00AD\nSecond\n \u200B \nThird\n\u200C"),
		"First\nSecond\nThird\n",
	);
	assert.equal(
		withoutInvisiblePadding("co\u00ADoperate\n"),
		"co\u00ADoperate\n",
	);
});

test("default pages take a short remainder; explicit limits are exact", () => {
	const text = "x".repeat(4_056);
	assert.deepEqual(pageText(text, { textOffset: 0 }).textPage, {
		offset: 0,
		totalChars: 4_056,
		nextOffset: null,
	});
	assert.equal(pageText(text, { textOffset: 0 }).text.length, 4_056);
	assert.deepEqual(
		pageText(text, { textOffset: 0, textLimit: 4_000 }).textPage,
		{
			offset: 0,
			totalChars: 4_056,
			nextOffset: 4_000,
		},
	);
	const longer = "x".repeat(4_501);
	assert.equal(pageText(longer, { textOffset: 0 }).textPage.nextOffset, 4_000);
	assert.equal(
		pageText(longer, { textOffset: 4_000 }).textPage.nextOffset,
		null,
	);
	const pair = `${"a".repeat(3_999)}😀${"b".repeat(1_000)}`;
	const first = pageText(pair, { textOffset: 0 });
	assert.equal(
		first.textPage.nextOffset,
		3_999,
		"never splits a surrogate pair",
	);
});

const m = (index: number) => `\uE000${index}\uE001`;

test("converted HTML always carries link markers; text/plain bodies never do", () => {
	const anchors = [
		{
			url: "https://example.com/pay",
			text: "",
			visible: false,
			imageAlt: "Pay now",
		},
		{ url: "https://example.com/pay", text: "Pay", visible: false },
		{ url: "https://example.com/x", text: "", visible: false, imageAlt: "" },
		{
			url: "https://example.com/",
			text: "https://example.com/",
			visible: true,
		},
		{ url: "https://example.com/unsub", text: "Unsubscribe", visible: false },
	];
	const body = readerText({
		text: "composition text is not used for reads",
		convertedHtml: {
			marked: `Big sale today \u200C \u200C \u200C \u200C\n\n${m(0)} Pay${m(1)}\n\nBig sale today\n\n\u00AD\n\n${m(2)}\n\nSee https://example.com/${m(3)}\n\nFooter Unsubscribe${m(4)}`,
			anchors,
		},
	});
	assert.deepEqual(body, {
		text: "Big sale today\n\n[1] Pay [1]\n\n[2]\n\nSee https://example.com/ [3]\n\nFooter Unsubscribe [4]",
		links: [
			{ n: 1, text: "Pay", url: "https://example.com/pay" },
			{ n: 2, text: "image", url: "https://example.com/x" },
			{ n: 3, text: "https://example.com/", url: "https://example.com/" },
			{ n: 4, text: "Unsubscribe", url: "https://example.com/unsub" },
		],
	});
	assert.deepEqual(
		readerText({
			text: "unused",
			convertedHtml: { marked: `Buy ${m(0)}`, anchors: anchors.slice(0, 1) },
		}).links,
		[{ n: 1, text: "Pay now", url: "https://example.com/pay" }],
		"a picture-only link is labelled by its alt text",
	);
	assert.deepEqual(
		readerText({
			text: "unused",
			convertedHtml: { marked: "No links here", anchors: [] },
		}),
		{ text: "No links here" },
	);
	const plain = {
		text: "Same line\n\nSame line\nSee https://example.com/a [1]",
	};
	assert.deepEqual(
		readerText(plain),
		{ text: plain.text },
		"a real text/plain body keeps its URLs, brackets and repeated lines",
	);
});

test("sender text that looks like a marker is escaped and never numbered", () => {
	const body = readerText({
		text: "unused",
		convertedHtml: {
			marked: `See note [1] and [22]. Read more${m(0)} [ 3 ] [x]`,
			anchors: [
				{ url: "https://example.com/more", text: "Read more", visible: false },
			],
		},
	});
	assert.equal(body.text, "See note \\[1] and \\[22]. Read more [1] [ 3 ] [x]");
	assert.deepEqual(
		[...body.text.matchAll(/(?<!\\)\[(\d+)\]/g)].map((match) => match[1]),
		["1"],
		"only the real marker reads as [n]",
	);
});

test("markers are numbered after cleanup, so every number appears in the text", () => {
	const body = readerText({
		text: "unused",
		convertedHtml: {
			marked: `Weekly picks${m(0)}\n\nWeekly picks${m(1)}\n\nShop${m(2)}`,
			anchors: [
				{ url: "https://example.com/a", text: "Weekly picks", visible: false },
				{ url: "https://example.com/b", text: "Weekly picks", visible: false },
				{ url: "https://example.com/c", text: "Shop", visible: false },
			],
		},
	});
	assert.equal(body.text, "Weekly picks [1]\n\nShop [2]");
	assert.deepEqual(
		body.links?.map(({ n, url }) => [n, url]),
		[
			[1, "https://example.com/a"],
			[2, "https://example.com/c"],
		],
	);
});

test("converted text collapses blank-looking lines and joins bare list markers", () => {
	const body = readerText({
		text: "unused",
		convertedHtml: {
			marked:
				"Steps  \n \t \n\u00A0\n   \n1.\n\n\n\nFirst step\n2)\nSecond step\n-\n-\nItem\n12\nNot a marker\n\u2022",
			anchors: [],
		},
	});
	assert.equal(
		body.text,
		"Steps\n\n1. First step\n2) Second step\n-\n- Item\n12\nNot a marker\n\u2022",
	);
	const plain = "1.\n\nFirst\n   \nSecond";
	assert.equal(
		readerText({ text: plain }).text,
		plain,
		"text/plain bodies keep their layout",
	);
});

test("model-facing references leave out Bridge internal IDs", () => {
	const message = boundedMessage({
		uid: 1,
		uidValidity: "7",
		subject: "Subject",
		from: [],
		senderEmails: [],
		to: [],
		cc: [],
		flags: [],
		unread: false,
		references: [
			"<root@example.com>",
			"<abc123@protonmail.internalid>",
			"<parent@example.com>",
		],
	});
	assert.deepEqual(message.references, [
		"<root@example.com>",
		"<parent@example.com>",
	]);
	assert.equal(message.omitted, undefined);
});
