import { strict as assert } from "node:assert";
import { test } from "node:test";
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

test("composition text keeps targets after anchor text", () => {
	const text = composedHtmlText(newsletter);
	assert.match(text, /^https:\/\/track\.example\.com\/r\?id=1$/m);
	assert.match(
		text,
		/our shop \[https:\/\/track\.example\.com\/r\?id=2&x=long\]/,
	);
	assert.match(text, /Unsubscribe \[https:\/\/track\.example\.com\/unsub\]/);
});

test("marked text puts one mark after each anchor and records its target", () => {
	const { text, anchors } = markedHtmlText(newsletter);
	assert.deepEqual(anchors, [
		{
			url: "https://track.example.com/r?id=1",
			text: "",
			visible: false,
			imageAlt: "Logo",
		},
		{
			url: "https://track.example.com/r?id=2&x=long",
			text: "our shop",
			visible: false,
		},
		{
			url: "https://shop.example.com/",
			text: "https://shop.example.com/",
			visible: true,
		},
		{ url: "help@example.com", text: "help@example.com", visible: true },
		{
			url: "https://track.example.com/r?id=3",
			text: "",
			visible: false,
			imageAlt: "",
		},
		{
			url: "https://track.example.com/unsub",
			text: "Unsubscribe",
			visible: false,
		},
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
