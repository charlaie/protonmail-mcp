declare module "html-to-text" {
	export type DomNode = {
		type?: string;
		name?: string;
		data?: string;
		attribs?: Record<string, string>;
		children?: DomNode[];
	};

	type BlockTextBuilder = {
		pushWordTransform(transform: (word: string) => string): void;
		popWordTransform(): void;
		addInline(text: string, options?: { noWordTransform?: boolean }): void;
		openTable(): void;
		openTableRow(): void;
		openTableCell(options?: { maxColumnWidth?: number }): void;
		closeTableCell(options?: { colspan?: number; rowspan?: number }): void;
		closeTableRow(): void;
		closeTable(options: {
			tableToString: (
				rows: { colspan: number; rowspan: number; text: string }[][],
			) => string;
			leadingLineBreaks?: number;
			trailingLineBreaks?: number;
		}): void;
	};

	export type FormatCallback = (
		elem: DomNode,
		walk: (nodes: DomNode[] | undefined, builder: BlockTextBuilder) => void,
		builder: BlockTextBuilder,
		formatOptions: { leadingLineBreaks?: number; trailingLineBreaks?: number },
	) => void;

	export type HtmlToTextOptions = {
		wordwrap?: false | number;
		selectors?: Array<{
			selector: string;
			format: string;
			options?: { leadingLineBreaks?: number; trailingLineBreaks?: number };
		}>;
		formatters?: Record<string, FormatCallback>;
	};

	export function htmlToText(html: string, options?: HtmlToTextOptions): string;
}
