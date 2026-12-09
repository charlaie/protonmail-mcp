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

test("default pages take a short remainder; explicit limits are maximums", () => {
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
		"without whitespace nearby the page ends at the limit",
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

/** Follows nextOffset to the end and checks each page against the limit. */
function pages(text: string, textLimit?: number) {
	const parts: string[] = [];
	let offset: number | null = 0;
	while (offset !== null) {
		const page = pageText(text, { textOffset: offset, textLimit });
		if (textLimit !== undefined) assert.ok(page.text.length <= textLimit);
		parts.push(page.text);
		offset = page.textPage.nextOffset;
	}
	assert.equal(parts.join(""), text, "pages join back to the full text");
	return parts;
}

test("pages end at a word break and keep link markers whole", () => {
	const words = `${"Some words here ".repeat(4)}Download the Guide [42] now`;
	const parts = pages(words, words.indexOf("Download") + 5);
	assert.ok(parts[0]?.endsWith("here "), JSON.stringify(parts));
	assert.ok(parts[1]?.startsWith("Download"));

	const marker = `${"word ".repeat(10)}Read the Guide [42] and [image: Spring sale] [7] end`;
	for (let limit = 2; limit < marker.length; limit++)
		for (const part of pages(marker, limit)) {
			// Below the picture label's length a page cannot hold it whole.
			if (limit < "[image: Spring sale] [7]".length) continue;
			assert.doesNotMatch(part, /\[[^\]]*$/, `limit ${limit}: ${part}`);
			assert.doesNotMatch(part, /^[^[]*\]/, `limit ${limit}: ${part}`);
		}
	for (const limit of [24, 30, 45, 60])
		for (const part of pages(marker, limit)) {
			assert.doesNotMatch(
				part,
				/^\[\d+\]/,
				"a marker stays with the word before it",
			);
			assert.doesNotMatch(
				part,
				/\[image: [^\]]*$/,
				"a picture label stays whole",
			);
		}

	const flowing = "lorem ipsum ".repeat(1_000);
	for (const part of pages(flowing).slice(0, -1))
		assert.ok(part.endsWith(" "), "default pages end at a word break too");

	const glued = "x".repeat(200);
	assert.equal(
		pageText(`${glued} ${glued}`, { textOffset: 0, textLimit: 300 }).textPage
			.nextOffset,
		300,
		"a word break more than 80 characters back is not used",
	);
});

const m = (index: number) => `\uE000${index}\uE001`;

test("converted HTML carries link markers; text/plain bodies never do", () => {
	const anchors = [
		{ url: "https://example.com/pay", text: "", imageAlt: "Pay now" },
		{ url: "https://example.com/pay", text: "Pay" },
		{ url: "https://example.com/x", text: "", imageAlt: "" },
		{ url: "https://example.com/", text: "https://example.com/" },
		{ url: "https://example.com/unsub", text: "Unsubscribe" },
	];
	const body = readerText({
		text: "composition text is not used for reads",
		convertedHtml: {
			marked: `Big sale today \u200C \u200C \u200C \u200C\n\n${m(0)} Pay${m(1)}\n\nBig sale today\n\n\u00AD\n\n${m(2)}\n\nSee https://example.com/${m(3)}\n\nFooter Unsubscribe${m(4)}`,
			anchors,
		},
	});
	assert.equal(
		body.text,
		"Big sale today\n\n[image: Pay now] Pay [1]\n\nSee https://example.com/ [3]\n\nFooter Unsubscribe [4]",
	);
	assert.deepEqual(
		body.links?.map(({ n, text, url }) => [n, text, url]),
		[
			[1, "Pay", "https://example.com/pay"],
			[2, "image", "https://example.com/x"],
			[3, "https://example.com/", "https://example.com/"],
			[4, "Unsubscribe", "https://example.com/unsub"],
		],
		"a picture without alt text has no marker but keeps its number",
	);
	assert.deepEqual(
		readerText({
			text: "unused",
			convertedHtml: { marked: `Buy ${m(0)}`, anchors: anchors.slice(0, 1) },
		}),
		{
			text: "Buy [image: Pay now] [1]",
			links: [{ n: 1, text: "Pay now", url: "https://example.com/pay" }],
		},
		"a described picture link shows its alt text and marker",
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
			anchors: [{ url: "https://example.com/more", text: "Read more" }],
		},
	});
	assert.equal(body.text, "See note \\[1] and \\[22]. Read more [1] [ 3 ] [x]");
	assert.deepEqual(
		[...body.text.matchAll(/(?<!\\)\[(\d+)\]/g)].map((match) => match[1]),
		["1"],
		"only the real marker reads as [n]",
	);
});

test("links are numbered in document order, so a number means the same link on every page", () => {
	const body = readerText({
		text: "unused",
		convertedHtml: {
			marked: `Weekly picks${m(0)}\n\nWeekly picks${m(1)}\n\nShop${m(2)}`,
			anchors: [
				{ url: "https://example.com/a", text: "Weekly picks" },
				{ url: "https://example.com/b", text: "Weekly picks" },
				{ url: "https://example.com/c", text: "Shop" },
			],
		},
	});
	assert.equal(
		body.text,
		"Weekly picks [1]\n\nShop [3]",
		"the dropped repeat keeps its number in the list only",
	);
	assert.deepEqual(
		body.links?.map(({ n, url }) => [n, url]),
		[
			[1, "https://example.com/a"],
			[2, "https://example.com/b"],
			[3, "https://example.com/c"],
		],
	);
});

test("converted text collapses blank-looking lines and joins bare list markers", () => {
	const body = readerText({
		text: "unused",
		convertedHtml: {
			marked:
				"Steps  \n \t \n\u00A0\n   \n1.\n\n\n\nFirst step\n2)\nSecond step\n-\n-\nItem\n12\nNot a marker\n(iv)\n\nFourth\nb)\nSecond letter\n(B)\nCapital\nab.\nNot a label\n(i)\n(ii)\n\u2022",
			anchors: [],
		},
	});
	assert.equal(
		body.text,
		"Steps\n\n1. First step\n2) Second step\n-\n- Item\n12\nNot a marker\n(iv) Fourth\nb) Second letter\n(B) Capital\nab.\nNot a label\n(i)\n(ii)\n\u2022",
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
