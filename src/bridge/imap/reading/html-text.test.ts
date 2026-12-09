import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readerText } from "@/mail/reading/view.js";
import { composedHtmlText, markedHtmlText } from "./html-text.js";

const newsletter = `<html><body>
<table><tr><td><a href="https://track.example.com/r?id=1"><img src="https://img.example.com/logo.png" alt="Logo"></a></td></tr></table>
<p>Visit <a href="https://track.example.com/r?id=2&amp;x=long">our shop</a> or https://shop.example.com directly.</p>
<p><a href="https://shop.example.com/">https://shop.example.com/</a></p>
<p><a href="mailto:help@example.com">help@example.com</a> and <a href="#top">top</a></p>
<p><a href="https://track.example.com/r?id=3"><img src="https://img.example.com/x.png"></a></p>
<p>Footer <a href="https://track.example.com/unsub">Unsubscribe</a></p>
</body></html>`;

const mark = (index: number) => `\uE000${index}\uE001`;

/** The model-facing body of an HTML-only message. */
function read(html: string) {
	const { text, anchors } = markedHtmlText(html);
	return readerText({ text: "", convertedHtml: { marked: text, anchors } });
}

/** Item 8: converted layouts leave no blank-looking lines or stranded markers. */
function assertTidy(text: string) {
	assert.doesNotMatch(text, /^[^\S\n]+$/m, "no whitespace-only lines");
	assert.doesNotMatch(text, /\n{3,}/, "no runs of blank lines");
	assert.doesNotMatch(text, /[^\S\n]+$/m, "no trailing spaces");
	assert.doesNotMatch(text, /^\s*\[\d+\]\s*$/m, "no marker alone on a line");
	assert.doesNotMatch(text, / {2}\[\d+\]/, "no double space before a marker");
	assert.doesNotMatch(text, /[\uE000-\uE002]/u, "no mark characters");
}

test("composition text keeps targets after anchor text and is not changed by reads", () => {
	const text = composedHtmlText(newsletter);
	assert.match(text, /^https:\/\/track\.example\.com\/r\?id=1$/m);
	assert.match(
		text,
		/our shop \[https:\/\/track\.example\.com\/r\?id=2&x=long\]/,
	);
	assert.match(text, /Unsubscribe \[https:\/\/track\.example\.com\/unsub\]/);
	assert.match(
		text,
		/^help@example\.com \[help@example\.com\] and top$/m,
		"composition still prints a mailto target without its scheme",
	);
	assert.equal(
		composedHtmlText(
			"<table><tr><td>Name</td><td>Price</td></tr><tr><td>Item</td><td>$ 1</td></tr></table>",
		),
		"NamePriceItem$ 1",
		"composition keeps its own table rendering",
	);
});

test("marked text puts one mark after each anchor and keeps link schemes", () => {
	const { text, anchors } = markedHtmlText(newsletter);
	assert.deepEqual(anchors, [
		{ url: "https://track.example.com/r?id=1", text: "", imageAlt: "Logo" },
		{ url: "https://track.example.com/r?id=2&x=long", text: "our shop" },
		{ url: "https://shop.example.com/", text: "https://shop.example.com/" },
		{ url: "mailto:help@example.com", text: "help@example.com" },
		{ url: "https://track.example.com/r?id=3", text: "", imageAlt: "" },
		{ url: "https://track.example.com/unsub", text: "Unsubscribe" },
	]);
	assert.ok(text.startsWith(mark(0)));
	assert.ok(text.includes(`our shop${mark(1)} or https://shop.example.com`));
	assert.ok(
		text.includes(`help@example.com${mark(3)} and top\n`),
		"fragment links get no mark",
	);
	assert.ok(text.endsWith(`Footer Unsubscribe${mark(5)}`));
	assert.ok(!text.includes("track.example.com"));
});

test("mark characters written by the sender cannot forge marks", () => {
	const { text, anchors } = markedHtmlText(
		'<p>Fake \uE0000\uE001 &#xE000;0&#xe001; &#57344;0&#57345; <a href="https://example.com/a">real</a></p>',
	);
	assert.equal(anchors.length, 1);
	assert.equal(text, `Fake 0 0 0 real${mark(0)}`);
});

const ORDER = `<table width="100%" cellpadding="0"><tr><td>
<table>
<tr><th>Name</th><th>QTY</th><th>Price</th></tr>
<tr><td><a href="https://shop.example.com/p/1">First item</a></td><td>1</td><td>$ 32.90</td></tr>
<tr><td><a href="https://shop.example.com/p/2"><img src="https://img.example.com/2.png" alt="Second item photo"></a> <a href="https://shop.example.com/p/2">Second item</a></td><td>1</td><td>$ 30.90</td></tr>
<tr><td>&nbsp;</td><td>&zwnj;</td><td></td></tr>
<tr><td></td><td><p>Total</p></td><td><p>$ 63.80</p></td></tr>
</table>
</td></tr></table>
<p>Thanks for your order.</p>`;

test("a data table reads one row per line with cells separated by |", () => {
	const body = read(ORDER);
	assert.equal(
		body.text,
		[
			"Name | QTY | Price",
			"First item [1] | 1 | $ 32.90",
			"[image: Second item photo] Second item [2] | 1 | $ 30.90",
			"Total | $ 63.80",
			"",
			"Thanks for your order.",
		].join("\n"),
	);
	assertTidy(body.text);
});

const STORY = `<p>Hello reader,</p><p>This week we have news.</p><h3>Story one</h3><p>Story text continues <a href="https://news.example.com/1">here</a>.</p>`;

test("nested layout tables read like the same content without tables", () => {
	const flowing = read(
		`${STORY}<div>Footer line</div><div>Click <a href="https://news.example.com/unsub">here</a> to unsubscribe</div>`,
	);
	const nested = read(`<table width="100%"><tr><td align="center">
<table width="600"><tr><td><a href="https://news.example.com/"><img src="https://img.example.com/logo.png" alt=""></a></td></tr>
<tr><td>&nbsp;</td></tr>
<tr><td><table><tr><td>${STORY}</td></tr></table></td></tr>
<tr><td style="height:20px">&#8203;</td></tr>
<tr><td>Footer line</td></tr>
<tr><td>Click <a href="https://news.example.com/unsub">here</a> to unsubscribe</td></tr>
</table></td></tr></table>`);
	assert.equal(
		nested.text,
		flowing.text.replace("[1]", "[2]").replace("[2] to", "[3] to"),
	);
	assert.equal(
		nested.text,
		"Hello reader,\n\nThis week we have news.\n\nSTORY ONE\n\nStory text continues here [2].\n\nFooter line\nClick here [3] to unsubscribe",
	);
	assert.ok(!nested.text.includes("|"), "layout rows get no separators");
	assertTidy(nested.text);
	assert.deepEqual(nested.links?.[0], {
		n: 1,
		text: "image",
		url: "https://news.example.com/",
	});
});

const INVITE = `<p>Will you attend?</p>
<a href="mailto:organizer@example.com?subject=Yes"><div style="padding:8px">Yes</div></a>
<a href="https://calendar.example.com/r/no"><table><tr><td>No</td></tr></table></a>
<a href="https://calendar.example.com/r/maybe"><p><span>Maybe</span></p></a>
<p><a href="https://example.com/en">English </a> | <a href="https://example.com/de">Deutsch</a>&shy;</p>`;

test("a marker stays on the line of its anchor's last text", () => {
	const body = read(INVITE);
	assert.equal(
		body.text,
		"Will you attend?\n\nYes [1]\n\nNo [2]\n\nMaybe [3]\n\nEnglish [4] | Deutsch [5]",
	);
	assertTidy(body.text);
	assert.deepEqual(body.links?.[0], {
		n: 1,
		text: "Yes",
		url: "mailto:organizer@example.com?subject=Yes",
	});
});

const PICTURES = `<p><a href="https://example.com/app"><img src="https://img.example.com/a.png" alt="Get the [app]
 now"></a></p>
<p><a href="https://example.com/track"><img src="https://img.example.com/t.png"></a></p>
<p><a href="https://example.com/empty"></a></p>
<p>Download our guide <a href="https://example.com/guide"><img src="https://img.example.com/g.png"></a></p>
<p><a href="https://example.com/sale"><img src="https://img.example.com/s.png" alt="Spring sale"></a></p>
<table><tr><td><a href="https://example.com/fb"><img src="https://img.example.com/fb.png"></a></td><td><a href="https://example.com/x"><img src="https://img.example.com/x.png"></a></td></tr></table>
<p>Visit <a href="https://example.com/app">our app page</a></p>`;

test("picture links show their alt text, and links nobody can see only appear in the list", () => {
	const body = read(PICTURES);
	assert.equal(
		body.text,
		"[image: Get the app now]\n\nDownload our guide\n\n[image: Spring sale] [5]\n\nVisit our app page [1]",
	);
	assertTidy(body.text);
	assert.deepEqual(
		body.links?.map(({ n, text, url, context }) => [n, text, url, context]),
		[
			[1, "our app page", "https://example.com/app", undefined],
			[2, "image", "https://example.com/track", undefined],
			[3, "link", "https://example.com/empty", undefined],
			[4, "image", "https://example.com/guide", undefined],
			[5, "Spring sale", "https://example.com/sale", undefined],
			[6, "image", "https://example.com/fb", undefined],
			[7, "image", "https://example.com/x", undefined],
		],
	);
});

test("generic link text gets the line around the link as context", () => {
	const body =
		read(`<p>Thanks for subscribing to our weekly digest of news and stories from the example community and friends. To stop these emails click <a href="https://example.com/unsub">here</a> at any time, or see <a href="https://example.com/privacy">our privacy notice</a>.</p>
<p>Questions?</p><p><a href="https://example.com/contact">Read more</a></p>
<p><a href="https://example.com/1">1</a> <a href="https://example.com/2">2</a></p>`);
	assertTidy(body.text);
	const contexts = Object.fromEntries(
		(body.links ?? []).map(({ text, context }) => [text, context]),
	);
	assert.equal(
		contexts.here,
		"…community and friends. To stop these emails click here [1] at any time, or see our privacy…",
	);
	assert.ok((contexts.here ?? "").length <= 100);
	assert.equal(contexts["our privacy notice"], undefined);
	assert.equal(contexts["Read more"], "Questions? Read more [3]");
	assert.equal(
		contexts["1"],
		"Read more [3] 1 [4] 2 [5]",
		"other markers stay as shown; a short line takes the line before",
	);
});

test("bracketed numbers in sender text are escaped, in text and alt text", () => {
	const body = read(
		'<p>See note [1] and &#91;2&#93;. <a href="https://example.com/more">Read [3] more</a> [ 4 ]</p>',
	);
	assert.equal(
		body.text,
		"See note \\[1] and \\[2]. Read \\[3] more [1] [ 4 ]",
	);
});

test("stranded list labels join their text", () => {
	const body = read(
		"<table><tr><td>(i)</td></tr></table><p>&nbsp;</p><p>First clause text</p><p>(ii) Second clause</p><div>a.</div><div>Lettered item</div><div>(iv)</div><div>(v)</div><div>Not joined to a label</div>",
	);
	assert.equal(
		body.text,
		"(i) First clause text\n\n(ii) Second clause\n\na. Lettered item\n(iv)\n(v) Not joined to a label",
	);
	assertTidy(body.text);
});

test("links with no marker in the body get no context", () => {
	const body = read(`<p>Thank you for your interest.</p>
<p><a href="https://example.com/unsubscribe">Unsubscribe</a> | <a href="https://example.com/disclaimer">Disclaimer</a> | <a href="https://example.com/cookies">Cookie policy</a><a href="https://example.com/hidden"></a></p>
<p>Read our news <a href="https://example.com/news"><img src="https://img.example.com/n.png"></a></p>`);
	assert.equal(
		body.text,
		"Thank you for your interest.\n\nUnsubscribe [1] | Disclaimer [2] | Cookie policy [3]\n\nRead our news",
	);
	assert.deepEqual(
		body.links?.map(({ n, text, context }) => [n, text, context]),
		[
			[1, "Unsubscribe", undefined],
			[2, "Disclaimer", undefined],
			[3, "Cookie policy", undefined],
			[4, "link", undefined],
			[5, "image", undefined],
		],
	);
});

test("context shows the body line with every marker beside its own text", () => {
	const body = read(
		'<p>Will you attend?</p><p><a href="https://calendar.example.com/yes">Yes</a> <a href="https://calendar.example.com/no">No</a> <a href="https://calendar.example.com/maybe">Maybe</a></p>',
	);
	assert.equal(body.text, "Will you attend?\n\nYes [1] No [2] Maybe [3]");
	assert.equal(
		body.links?.find(({ n }) => n === 2)?.context,
		"Yes [1] No [2] Maybe [3]",
	);
});

test("a long context is cut around its marker without splitting any marker", () => {
	const cells = Array.from(
		{ length: 12 },
		(_, index) =>
			`<a href="https://example.com/${index}">${index % 3 === 0 ? `<img src="https://img.example.com/${index}.png" alt="Picture number ${index}">` : `Topic ${index}`}</a>`,
	);
	cells.splice(6, 0, 'and more <a href="https://example.com/here">here</a>');
	const body = read(`<p>${cells.join(" ")}</p>`);
	const context = body.links?.find(({ text }) => text === "here")?.context;
	assert.ok(context, JSON.stringify(body.links));
	assert.ok(context.length <= 100, context);
	assert.match(context, /and more here \[\d+\]/);
	const inner = context.replace(/^…|…$/g, "");
	assert.ok(
		body.text.includes(inner),
		"the context is a piece of the body line",
	);
	assert.doesNotMatch(inner, /^[^[]*\]/, "no marker cut at the start");
	assert.doesNotMatch(inner, /\[[^\]]*$/, "no marker cut at the end");
	for (const label of inner.matchAll(/\[image: [^\]]*\]/g))
		assert.ok(
			inner.slice((label.index ?? 0) + label[0].length).startsWith(" ["),
			"a picture label keeps its marker",
		);
});
