import { type DomNode, type HtmlToTextOptions, htmlToText } from "html-to-text";
import {
	ANCHOR_MARK_PATTERN,
	type HtmlAnchor,
	LINK_MARK_CHARS,
	linkMark,
} from "@/mail/reading/links.js";

const BASE_OPTIONS: HtmlToTextOptions = {
	wordwrap: false,
	selectors: [{ selector: "img", format: "skip" }],
};

// Mark characters (and their entities) in the sender's HTML would forge markers.
const FORGED_MARKS = new RegExp(
	`[${LINK_MARK_CHARS}]|&#x0*e00[01];?|&#0*5734[45];?`,
	"gi",
);
const MARK_OR_STRAY = new RegExp(
	`${ANCHOR_MARK_PATTERN.source}|[${LINK_MARK_CHARS}]`,
	"g",
);

/** Link target as html-to-text's anchor formatter would print it. */
function anchorTarget(href: string | undefined) {
	const target = href?.trim().replace(/^mailto:/i, "") ?? "";
	return target.startsWith("#") ? "" : target;
}

/** The alt text of the first image inside an anchor, if any. */
function imageAlt(nodes: DomNode[] | undefined): string | undefined {
	for (const node of nodes ?? []) {
		if (node.name === "img") return node.attribs?.alt?.trim() ?? "";
		const nested = imageAlt(node.children);
		if (nested !== undefined) return nested;
	}
	return undefined;
}

/**
 * The plain text that composition quotes: anchor text followed by its target
 * in brackets, or the bare target when the anchor has no text.
 */
export function composedHtmlText(html: string) {
	return htmlToText(html, BASE_OPTIONS).trim();
}

/**
 * Plain text of an HTML-only body for model-facing reads. Each anchor with a
 * target is replaced by its text followed by a mark naming its entry in
 * `anchors`; mail/reading/links.ts numbers the marks as [n] markers.
 */
export function markedHtmlText(html: string) {
	const anchors: HtmlAnchor[] = [];
	const text = htmlToText(html.replace(FORGED_MARKS, ""), {
		...BASE_OPTIONS,
		selectors: [
			...(BASE_OPTIONS.selectors ?? []),
			{ selector: "a", format: "markedAnchor" },
		],
		formatters: {
			markedAnchor(elem, walk, builder) {
				const url = anchorTarget(elem.attribs?.href);
				const words: string[] = [];
				builder.pushWordTransform((word) => {
					words.push(word);
					return word;
				});
				walk(elem.children, builder);
				builder.popWordTransform();
				if (!url) return;
				const shown = words.join("");
				const alt = shown ? undefined : imageAlt(elem.children);
				anchors.push({
					url,
					text: words.join(" "),
					visible: shown === url,
					...(alt === undefined ? {} : { imageAlt: alt }),
				});
				builder.addInline(linkMark(anchors.length - 1), {
					noWordTransform: true,
				});
			},
		},
	});
	// Keep only well-formed marks this conversion produced.
	const marked = text.replace(
		MARK_OR_STRAY,
		(match, index: string | undefined) =>
			index !== undefined && Number(index) < anchors.length ? match : "",
	);
	return { text: marked.trim(), anchors };
}
