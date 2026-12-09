import {
	type DomNode,
	type FormatCallback,
	type HtmlToTextOptions,
	htmlToText,
} from "html-to-text";
import { INVISIBLE_MARKS } from "@/mail/reading/invisible.js";
import {
	ANCHOR_MARK_PATTERN,
	type HtmlAnchor,
	isSilentAnchor,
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

/** Link target with its scheme; fragment links point into the message itself. */
function anchorTarget(href: string | undefined) {
	const target = href?.trim() ?? "";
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

// Elements whose paragraph spacing (a blank line) a table row keeps.
const PARAGRAPH_TAGS = new Set([
	"blockquote",
	"dl",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"hr",
	"ol",
	"p",
	"pre",
	"table",
	"ul",
]);
const ROW_GROUP_TAGS = new Set(["thead", "tbody", "tfoot"]);
const CELL_TAGS = new Set(["td", "th"]);

function containsParagraph(node: DomNode): boolean {
	return (node.children ?? []).some(
		(child) =>
			(child.name !== undefined && PARAGRAPH_TAGS.has(child.name)) ||
			containsParagraph(child),
	);
}

type RowLayout = { breaks: 1 | 2 };
type RenderedRow = { text: string; breaks: number; data: boolean };

/**
 * Tables render one row per line. A row with two or more cells that each
 * hold one line of text is a data row, shown as `cell | cell`. Other rows are
 * layout: their cells read as flowing text, keeping the blank lines their
 * paragraphs had. Cells holding nothing a reader sees are ignored.
 */
function tableFormatter(anchors: HtmlAnchor[]): FormatCallback {
	// Spacer cells hold only spaces, invisible marks or links a reader cannot see.
	const silentOnly = new RegExp(
		`^(?:[\\s${INVISIBLE_MARKS}]|${ANCHOR_MARK_PATTERN.source})*$`,
	);
	const visible = (text: string) =>
		!silentOnly.test(
			text.replace(ANCHOR_MARK_PATTERN, (mark, index: string) => {
				const anchor = anchors[Number(index)];
				return anchor && !isSilentAnchor(anchor) ? "x" : mark;
			}),
		);

	return (elem, walk, builder, options) => {
		const layouts: RowLayout[] = [];
		builder.openTable();
		const cell = (children: DomNode[]) => {
			builder.openTableCell();
			walk(children, builder);
			builder.closeTableCell();
		};
		const row = (node: DomNode, cells: () => void) => {
			builder.openTableRow();
			cells();
			builder.closeTableRow();
			layouts.push({ breaks: containsParagraph(node) ? 2 : 1 });
		};
		const walkTable = (node: DomNode) => {
			if (node.type === "text" && !node.data?.trim()) return;
			if (node.name && ROW_GROUP_TAGS.has(node.name)) {
				for (const child of node.children ?? []) walkTable(child);
				return;
			}
			if (node.name === "tr") {
				row(node, () => {
					for (const child of node.children ?? []) {
						if (child.type === "text" && !child.data?.trim()) continue;
						cell(
							child.name && CELL_TAGS.has(child.name)
								? (child.children ?? [])
								: [child],
						);
					}
				});
				return;
			}
			// Content outside rows (captions, stray markup) becomes a one-cell row.
			row(node, () =>
				cell(
					node.name && CELL_TAGS.has(node.name)
						? (node.children ?? [])
						: [node],
				),
			);
		};
		for (const child of elem.children ?? []) walkTable(child);
		builder.closeTable({
			tableToString: (rows) => {
				const rendered: RenderedRow[] = [];
				rows.forEach((cells, index) => {
					const texts = cells
						.map((item) => item.text.trim())
						.filter((text) => text && visible(text));
					if (texts.length === 0) return;
					const breaks = layouts[index]?.breaks ?? 1;
					const data =
						texts.length > 1 && texts.every((text) => !text.includes("\n"));
					rendered.push({
						text: data ? texts.join(" | ") : texts.join("\n".repeat(breaks)),
						breaks,
						data,
					});
				});
				return rendered
					.map((item, index) => {
						const previous = rendered[index - 1];
						if (!previous) return item.text;
						const breaks =
							previous.data && item.data
								? 1
								: Math.max(previous.breaks, item.breaks);
						return `${"\n".repeat(breaks)}${item.text}`;
					})
					.join("");
			},
			leadingLineBreaks: options.leadingLineBreaks ?? 2,
			trailingLineBreaks: options.trailingLineBreaks ?? 2,
		});
	};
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
 * `anchors`; mail/reading/links.ts numbers the marks as [n] markers. Tables
 * render row by row.
 */
export function markedHtmlText(html: string) {
	const anchors: HtmlAnchor[] = [];
	const text = htmlToText(html.replace(FORGED_MARKS, ""), {
		...BASE_OPTIONS,
		selectors: [
			...(BASE_OPTIONS.selectors ?? []),
			{ selector: "a", format: "markedAnchor" },
			{
				selector: "table",
				format: "rowTable",
				options: { leadingLineBreaks: 2, trailingLineBreaks: 2 },
			},
		],
		formatters: {
			rowTable: tableFormatter(anchors),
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
				const alt = words.length ? undefined : imageAlt(elem.children);
				anchors.push({
					url,
					text: words.join(" "),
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
