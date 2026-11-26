import { strict as assert } from "node:assert";
import { test } from "node:test";
import { operationPageResponse } from "./responses.js";

test("recovery pages retain oversized records and continue from the last returned row", async () => {
	const records = [
		{ reason: "x".repeat(40_000) },
		{ reason: "y".repeat(40_000) },
		{ reason: "z".repeat(70_000) },
	];
	const load = async (limit: number, offset: number) =>
		records.slice(offset, offset + limit);
	for (const [offset, operation] of records.entries()) {
		const response = await operationPageResponse(
			load,
			{ limit: 3, offset },
			(record) => record,
		);
		assert.deepEqual(response.structuredContent, {
			operations: [operation],
			nextOffset: offset + 1 < records.length ? offset + 1 : null,
		});
	}
});
