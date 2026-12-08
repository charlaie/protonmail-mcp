declare module "html-to-text" {
	export type DomNode = {
		name?: string;
		attribs?: Record<string, string>;
		children?: DomNode[];
	};

	type BlockTextBuilder = {
		pushWordTransform(transform: (word: string) => string): void;
		popWordTransform(): void;
		addInline(text: string, options?: { noWordTransform?: boolean }): void;
	};

	type Formatter = (
		elem: DomNode,
		walk: (nodes: DomNode[] | undefined, builder: BlockTextBuilder) => void,
		builder: BlockTextBuilder,
		formatOptions: Record<string, unknown>,
	) => void;

	export type HtmlToTextOptions = {
		wordwrap?: false | number;
		selectors?: Array<{
			selector: string;
			format: string;
		}>;
		formatters?: Record<string, Formatter>;
	};

	export function htmlToText(html: string, options?: HtmlToTextOptions): string;
}
