import { listPage } from "@/mail/reading/list-page.js";
import { toolError } from "@/shared/mail-error.js";

/** Return a text response. */
export function textResponse(text: string) {
	return {
		content: [
			{
				type: "text" as const,
				text,
			},
		],
	};
}

/** Return a JSON object as a text response. */
export function jsonResponse(value: object) {
	return {
		...textResponse(JSON.stringify(value)),
		structuredContent: value,
	};
}

export function errorResponse(error: unknown) {
	return {
		...jsonResponse(toolError(error)),
		isError: true,
	};
}

/** Fetch one extra row to distinguish an exactly full final page. */
export async function operationPageResponse<Operation>(
	load: (limit: number, offset: number) => Promise<Operation[]>,
	page: { limit: number; offset: number },
	present: (operation: Operation) => object,
) {
	const operations = (await load(page.limit + 1, page.offset)).map(present);
	const result = listPage(
		operations,
		{ limit: page.limit, offset: 0 },
		{
			allowOversizedFirstItem: true,
		},
	);
	return jsonResponse({
		operations: result.items,
		nextOffset:
			result.nextOffset === null ? null : page.offset + result.nextOffset,
	});
}
