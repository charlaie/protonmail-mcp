import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { isSpecType } from "@modelcontextprotocol/server";
import { createImapService } from "@/bridge/imap/service.js";
import {
	FakeImap,
	fixtureMessage,
	testConfig,
} from "@/bridge/testing/fixtures.js";
import { BatchReadSchema } from "@/mail/reading/batch.js";
import { createTestClient } from "@/mcp/integration/test-client.js";
import { createServer } from "@/mcp/server.js";
import { createReadPolicy } from "@/policy/schema.js";
import { saveReadPolicy } from "@/policy/store.js";
import type { ToolName } from "@/policy/tools.js";
import { ToolErrorSchema } from "@/shared/mail-error.js";
import {
	GetMessageOutputSchema,
	MailboxesOutputSchema,
	MessageLinksOutputSchema,
	SearchOutputSchema,
	ThreadOutputSchema,
} from "./schemas.js";

async function fixture(
	t: TestContext,
	allowedTools: ToolName[] = ["search_messages", "batch_get_messages"],
) {
	const directory = await mkdtemp(join(tmpdir(), "protonmail-reading-mcp-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const policyFile = join(directory, "policy.json");
	const policy = createReadPolicy({
		bridgeUser: testConfig.user,
		allowedMailboxes: ["INBOX"],
		allowedTools,
		allowedSenderEmails: ["trusted@example.com"],
	});
	await saveReadPolicy(policy, policyFile);
	const fake = new FakeImap();
	fake.mailboxes.set(
		"INBOX",
		Array.from({ length: 151 }, (_, index) => fixtureMessage(index + 1)),
	);
	const imap = createImapService(testConfig, {
		run: async (operation) => operation(fake),
	});
	const client = await createTestClient(t, () =>
		createServer({
			config: testConfig,
			policyFile,
			operationsDirectory: directory,
			imap,
		}),
	);
	return { client, fake, policy, policyFile };
}

test("MCP pages identities directly into ordered batch reads with only those tool grants", async (t) => {
	const { client, fake } = await fixture(t);
	const firstResult = await client.callTool("search_messages", {
		mailbox: "INBOX",
		projection: "ids",
		limit: 100,
	});
	assert.ok(isSpecType.CallToolResult(firstResult));
	assert.equal(firstResult.isError, undefined);
	const first = SearchOutputSchema.parse(firstResult.structuredContent);
	assert.ok(first.status === "ok" && first.projection === "ids");
	assert.equal(first.messages.length, 100);
	assert.ok(first.nextCursor);
	const nextResult = await client.callTool("search_messages", {
		mailbox: "INBOX",
		projection: "ids",
		limit: 100,
		cursor: first.nextCursor,
	});
	assert.ok(isSpecType.CallToolResult(nextResult));
	const next = SearchOutputSchema.parse(nextResult.structuredContent);
	assert.ok(next.status === "ok");
	assert.equal(next.messages.length, 51);
	assert.equal(next.nextCursor, null);
	assert.equal(
		new Set([...first.messages, ...next.messages].map(({ uid }) => uid)).size,
		151,
	);
	assert.equal(fake.sourceFetches, 0);
	const reference = first.messages[0];
	assert.ok(reference);
	const batchResult = await client.callTool("batch_get_messages", {
		messages: [
			reference,
			{ ...reference, uid: 999 },
			{ ...reference, mailbox: "Denied" },
			{ ...reference, uidValidity: "8" },
			reference,
		],
	});
	assert.ok(isSpecType.CallToolResult(batchResult));
	assert.equal(batchResult.isError, undefined);
	const batch = BatchReadSchema.parse(batchResult.structuredContent);
	assert.deepEqual(
		batch.items.map(({ kind }) => kind),
		["found", "not_found", "denied", "stale_identity", "found"],
	);
	assert.equal(fake.appends.length, 0);
	assert.equal(fake.downloads.length, 0);
});

test("new mail-access instances reject old cursors after policy edits and authorize current IDs-only policy", async (t) => {
	const { client, fake, policy, policyFile } = await fixture(t);
	const response = await client.callTool("search_messages", {
		mailbox: "INBOX",
		projection: "ids",
		limit: 2,
	});
	assert.ok(isSpecType.CallToolResult(response));
	const first = SearchOutputSchema.parse(response.structuredContent);
	assert.ok(first.status === "ok" && first.nextCursor);
	await saveReadPolicy(
		{ ...policy, allowedSenderEmails: ["different@example.com"] },
		policyFile,
	);
	const searches = fake.searches.length;
	const stale = await client.callTool("search_messages", {
		mailbox: "INBOX",
		projection: "ids",
		limit: 2,
		cursor: first.nextCursor,
	});
	assert.ok(isSpecType.CallToolResult(stale));
	assert.equal(stale.isError, true);
	assert.equal(
		ToolErrorSchema.parse(stale.structuredContent).error.code,
		"INVALID_INPUT",
	);
	assert.equal(fake.searches.length, searches);
	const fresh = await client.callTool("search_messages", {
		mailbox: "INBOX",
		projection: "ids",
		limit: 2,
	});
	assert.ok(isSpecType.CallToolResult(fresh));
	assert.deepEqual(SearchOutputSchema.parse(fresh.structuredContent), {
		status: "ok",
		projection: "ids",
		messages: [],
		nextCursor: null,
		withheld: { senderPolicy: 151 },
	});
	const deniedRead = await client.callTool("batch_get_messages", {
		messages: [{ mailbox: "INBOX", uid: 151, uidValidity: "7" }],
	});
	assert.ok(isSpecType.CallToolResult(deniedRead));
	assert.equal(deniedRead.isError, undefined);
	assert.equal(
		BatchReadSchema.parse(deniedRead.structuredContent).items[0]?.kind,
		"denied",
	);
	assert.equal(fake.sourceFetches, 0);
	await saveReadPolicy({ ...policy, allowedTools: [] }, policyFile);
	const revoked = await client.callTool("batch_get_messages", {
		messages: [{ mailbox: "INBOX", uid: 151, uidValidity: "7" }],
	});
	assert.ok(isSpecType.CallToolResult(revoked));
	assert.equal(revoked.isError, true);
	assert.equal(
		ToolErrorSchema.parse(revoked.structuredContent).error.code,
		"POLICY_DENIED",
	);
});

test("batch input validation is an outer error before Bridge reads", async (t) => {
	const { client, fake } = await fixture(t);
	for (const messages of [
		[],
		[{ mailbox: "INBOX", uid: 1 }],
		Array.from({ length: 21 }, () => ({
			mailbox: "INBOX",
			uid: 1,
			uidValidity: "7",
		})),
	]) {
		const result = await client.callTool("batch_get_messages", { messages });
		assert.ok(isSpecType.CallToolResult(result));
		assert.equal(result.isError, true);
	}
	assert.equal(fake.sourceFetches, 0);
});

test("message body pages are bounded, preserve Unicode, and can reconstruct the full text", async (t) => {
	const { client, fake } = await fixture(t, ["get_message"]);
	const text = `${"a".repeat(3999)}😀${"b".repeat(17000)}`;
	fake.mailboxes.set("INBOX", [fixtureMessage(1, { text })]);
	const identity = { mailbox: "INBOX", uid: 1, uidValidity: "7" };
	const parts: string[] = [];
	let offset = 0;
	do {
		const result = await client.callTool("get_message", {
			...identity,
			textOffset: offset,
		});
		assert.ok(isSpecType.CallToolResult(result));
		const page = GetMessageOutputSchema.parse(result.structuredContent);
		assert.ok(!("status" in page));
		assert.equal(page.textPage.offset, offset);
		assert.equal(page.textPage.totalChars, text.length);
		assert.ok(page.text.length <= 4000);
		assert.equal(Buffer.from(page.text).toString("utf8"), page.text);
		parts.push(page.text);
		if (page.textPage.nextOffset === null) break;
		assert.ok(page.textPage.nextOffset > offset);
		offset = page.textPage.nextOffset;
	} while (offset < text.length);
	assert.equal(parts.join(""), text);
	for (const args of [
		{ textOffset: text.length + 1 },
		{ textOffset: 4000 },
		{ textLimit: 16001 },
		{ textOffset: -1 },
	]) {
		const result = await client.callTool("get_message", {
			...identity,
			...args,
		});
		assert.equal(result.isError, true);
	}
	const end = await client.callTool("get_message", {
		...identity,
		textOffset: text.length,
	});
	assert.ok(isSpecType.CallToolResult(end));
	const page = GetMessageOutputSchema.parse(end.structuredContent);
	assert.ok(!("status" in page));
	assert.equal(page.text, "");
	assert.equal(page.textPage.nextOffset, null);
});

test("search and thread defaults return ten summaries without fetching bodies", async (t) => {
	const { client, fake } = await fixture(t, ["search_messages", "get_thread"]);
	fake.mailboxes.set(
		"INBOX",
		Array.from({ length: 15 }, (_, i) =>
			fixtureMessage(i + 1, {
				references: i ? ["<message-1@example.com>"] : [],
			}),
		),
	);
	const search = await client.callTool("search_messages", { mailbox: "INBOX" });
	assert.ok(isSpecType.CallToolResult(search));
	const page = SearchOutputSchema.parse(search.structuredContent);
	assert.ok(page.status === "ok");
	assert.equal(page.messages.length, 10);
	assert.ok(page.nextCursor);
	const thread = await client.callTool("get_thread", {
		mailbox: "INBOX",
		uid: 1,
		uidValidity: "7",
	});
	assert.ok(isSpecType.CallToolResult(thread));
	const result = ThreadOutputSchema.parse(thread.structuredContent);
	assert.equal(result.status, "ok");
	assert.ok("messages" in result);
	assert.equal(result.messages.length, 10);
	assert.equal(result.limitReached, true);
	assert.ok(
		result.messages.every(
			(message) =>
				message.bodyStatus === "not_requested" && !("text" in message),
		),
	);
	assert.equal(fake.sourceFetches, 0);
});

test("body paging handles empty text, explicit page sizes, and access changes between pages", async (t) => {
	const { client, fake, policy, policyFile } = await fixture(t, [
		"get_message",
	]);
	fake.mailboxes.set("INBOX", [
		fixtureMessage(1, { text: "" }),
		fixtureMessage(2, { text: "x".repeat(20_000) }),
	]);
	const identity = { mailbox: "INBOX", uidValidity: "7" };
	const emptyResult = await client.callTool("get_message", {
		...identity,
		uid: 1,
	});
	assert.ok(isSpecType.CallToolResult(emptyResult));
	const empty = GetMessageOutputSchema.parse(emptyResult.structuredContent);
	assert.ok(!("status" in empty));
	assert.deepEqual(
		{ mailbox: empty.mailbox, uid: empty.uid, uidValidity: empty.uidValidity },
		{ ...identity, uid: 1 },
		"reads return a complete reference for follow-up tools",
	);
	assert.equal(empty.text, "");
	assert.deepEqual(empty.textPage, {
		offset: 0,
		totalChars: 0,
		nextOffset: null,
	});
	const result = await client.callTool("get_message", {
		...identity,
		uid: 2,
		textLimit: 16_000,
	});
	assert.ok(isSpecType.CallToolResult(result));
	const page = GetMessageOutputSchema.parse(result.structuredContent);
	assert.ok(!("status" in page));
	assert.equal(page.text.length, 16_000);
	assert.equal(page.textPage.nextOffset, 16_000);
	await saveReadPolicy(
		{ ...policy, allowedSenderEmails: ["different@example.com"] },
		policyFile,
	);
	const reads = fake.sourceFetches;
	const denied = await client.callTool("get_message", {
		...identity,
		uid: 2,
		textOffset: page.textPage.nextOffset,
	});
	assert.ok(isSpecType.CallToolResult(denied));
	assert.equal(denied.isError, true);
	assert.equal(
		ToolErrorSchema.parse(denied.structuredContent).error.code,
		"POLICY_DENIED",
	);
	assert.equal(fake.sourceFetches, reads);
});

test("minimum body pages make progress through surrogate pairs", async (t) => {
	const { client, fake } = await fixture(t, ["get_message"]);
	const text = `a${"😀".repeat(5)}b`;
	fake.mailboxes.set("INBOX", [fixtureMessage(1, { text })]);
	const parts: string[] = [];
	let offset: number | null = 0;
	while (offset !== null) {
		const result = await client.callTool("get_message", {
			mailbox: "INBOX",
			uid: 1,
			uidValidity: "7",
			textOffset: offset,
			textLimit: 2,
		});
		const page = GetMessageOutputSchema.parse(result.structuredContent);
		assert.ok(!("status" in page));
		assert.ok(page.text.length > 0);
		parts.push(page.text);
		offset = page.textPage.nextOffset;
	}
	assert.equal(parts.join(""), text);
});

test("get_message caps repeated metadata on every page", async (t) => {
	const { client, fake } = await fixture(t, ["get_message"]);
	const message = fixtureMessage(1, {
		text: "x".repeat(10_000),
		references: Array.from(
			{ length: 200 },
			(_, index) => `<ref-${index}-${"r".repeat(40)}@example.com>`,
		),
	});
	assert.ok(message.envelope);
	message.envelope.to = Array.from({ length: 500 }, (_, index) => ({
		name: "n".repeat(500),
		address: `recipient-${index}@example.com`,
	}));
	fake.mailboxes.set("INBOX", [message]);
	for (const textOffset of [0, 4_000]) {
		const result = await client.callTool("get_message", {
			mailbox: "INBOX",
			uid: 1,
			uidValidity: "7",
			textOffset,
		});
		assert.ok(isSpecType.CallToolResult(result));
		const page = GetMessageOutputSchema.parse(result.structuredContent);
		assert.ok(!("status" in page));
		assert.equal(page.to.length, 20);
		assert.ok(page.to.every((entry) => entry.length <= 320));
		assert.equal(page.references.length, 10);
		assert.deepEqual(page.omitted, { to: 480, references: 190 });
		const content = result.content?.[0];
		assert.ok(content?.type === "text");
		assert.ok(Buffer.byteLength(content.text) < 16_384);
	}
});

test("thread limits keep the requested message and the newest others, and report omissions accurately", async (t) => {
	const { client, fake } = await fixture(t, ["get_thread"]);
	const replies = (count: number) =>
		Array.from({ length: count }, (_, i) =>
			fixtureMessage(i + 1, {
				references: i ? ["<message-1@example.com>"] : [],
			}),
		);
	const thread = async (limit: number) => {
		const result = await client.callTool("get_thread", {
			mailbox: "INBOX",
			uid: 1,
			uidValidity: "7",
			limit,
		});
		const parsed = ThreadOutputSchema.parse(result.structuredContent);
		assert.ok("messages" in parsed);
		return parsed;
	};
	fake.mailboxes.set("INBOX", replies(6));
	const limited = await thread(3);
	assert.deepEqual(
		limited.messages.map((message) => message.uid),
		[1, 5, 6],
	);
	assert.equal(limited.limitReached, true);
	fake.mailboxes.set("INBOX", replies(3));
	const exact = await thread(3);
	assert.equal(exact.messages.length, 3);
	assert.equal(exact.limitReached, false);
});

test("thread bodies spend the text budget on the newest messages first", async (t) => {
	const { client, fake } = await fixture(t, ["get_thread"]);
	fake.mailboxes.set(
		"INBOX",
		["a", "b", "c"].map((letter, i) =>
			fixtureMessage(i + 1, {
				references: i ? ["<message-1@example.com>"] : [],
				text: letter.repeat(20_000),
			}),
		),
	);
	const result = await client.callTool("get_thread", {
		mailbox: "INBOX",
		uid: 1,
		uidValidity: "7",
		includeText: true,
	});
	const parsed = ThreadOutputSchema.parse(result.structuredContent);
	assert.ok("messages" in parsed);
	assert.deepEqual(
		parsed.messages.map((message) => [message.uid, message.bodyStatus]),
		[
			[1, "unavailable"],
			[2, "unavailable"],
			[3, "included"],
		],
	);
	const newest = parsed.messages[2];
	assert.ok(newest?.bodyStatus === "included");
	assert.equal(newest.text, "c".repeat(20_000));
	assert.equal("headers" in newest, false);
});

test("thread JSON budget keeps the anchor and newest messages in chronological order", async (t) => {
	const { client, fake } = await fixture(t, ["get_thread"]);
	const recipients = Array.from({ length: 20 }, (_, index) => ({
		name: "\u0001".repeat(200),
		address: `recipient${index}@example.com`,
	}));
	fake.mailboxes.set(
		"INBOX",
		Array.from({ length: 10 }, (_, index) => {
			const message = fixtureMessage(index + 1, {
				references: index ? ["<message-1@example.com>"] : [],
			});
			return {
				...message,
				envelope: { ...message.envelope, to: recipients, cc: recipients },
			};
		}),
	);
	const result = await client.callTool("get_thread", {
		mailbox: "INBOX",
		uid: 1,
		uidValidity: "7",
		limit: 10,
	});
	const parsed = ThreadOutputSchema.parse(result.structuredContent);
	assert.ok("messages" in parsed);
	assert.equal(parsed.limitReached, true);
	assert.equal(parsed.discoveryComplete, true);
	assert.ok(Buffer.byteLength(JSON.stringify(parsed.messages)) <= 256 * 1024);
	const uids = parsed.messages.map(({ uid }) => uid);
	assert.ok(uids.length > 1 && uids.length < 10);
	assert.deepEqual(uids, [
		1,
		...Array.from(
			{ length: uids.length - 1 },
			(_, index) => 12 - uids.length + index,
		),
	]);
});

test("message pages reuse parsed content but recheck policy, flags, existence and UIDVALIDITY", async (t) => {
	const { client, fake } = await fixture(t, ["get_message"]);
	const message = fixtureMessage(1, { text: "x".repeat(8000) });
	fake.mailboxes.set("INBOX", [message]);
	const identity = { mailbox: "INBOX", uid: 1, uidValidity: "7" };
	await client.callTool("get_message", identity);
	assert.equal(fake.sourceFetches, 1);
	message.flags?.add("\\Seen");
	const response = await client.callTool("get_message", {
		...identity,
		textOffset: 4000,
	});
	assert.ok(isSpecType.CallToolResult(response));
	const result = GetMessageOutputSchema.parse(response.structuredContent);
	assert.ok("textPage" in result);
	assert.ok(result.flags.includes("\\Seen"));
	assert.equal(result.textPage.offset, 4000);
	assert.equal(fake.sourceFetches, 1);
	fake.mailboxes.set("INBOX", []);
	const removed = await client.callTool("get_message", identity);
	assert.ok(isSpecType.CallToolResult(removed));
	assert.equal(
		ToolErrorSchema.parse(removed.structuredContent).error.code,
		"NOT_FOUND",
	);
	fake.mailboxes.set("INBOX", [message]);
	fake.uidValidity = 8n;
	const stale = await client.callTool("get_message", identity);
	assert.ok(isSpecType.CallToolResult(stale));
	assert.equal(
		ToolErrorSchema.parse(stale.structuredContent).error.code,
		"STALE_IDENTITY",
	);
	assert.equal(fake.sourceFetches, 1);
});

test("mailbox lists paginate exact paths", async (t) => {
	const { client, fake } = await fixture(t, ["list_mailboxes"]);
	fake.mailboxes.clear();
	for (let i = 0; i < 120; i++)
		fake.mailboxes.set(`Folders/Box-${String(i).padStart(3, "0")}`, []);
	const paths: string[] = [];
	const pageSizes: number[] = [];
	let offset = 0;
	do {
		const response = await client.callTool("list_mailboxes", { offset });
		assert.ok(isSpecType.CallToolResult(response));
		const result = MailboxesOutputSchema.parse(response.structuredContent);
		assert.ok("mailboxes" in result);
		pageSizes.push(result.mailboxes.length);
		paths.push(...result.mailboxes.map((mailbox) => mailbox.path));
		if (result.nextOffset === null) break;
		offset = result.nextOffset;
	} while (offset < 120);
	assert.deepEqual(pageSizes, [50, 50, 20], "50 per page by default");
	assert.deepEqual(paths, [...fake.mailboxes.keys()].sort());
});

test("mailbox lists put allowed mailboxes first and can list only those", async (t) => {
	const { client, fake, policy, policyFile } = await fixture(t, [
		"list_mailboxes",
	]);
	fake.mailboxes.clear();
	for (let i = 0; i < 21; i++)
		fake.mailboxes.set(`Folders/Box-${String(i).padStart(2, "0")}`, []);
	for (const path of ["INBOX", "Sent", "Spam", "Trash", "Archive"])
		fake.mailboxes.set(path, []);
	await saveReadPolicy(
		{ ...policy, allowedMailboxes: ["Trash", "INBOX", "Sent", "Spam"] },
		policyFile,
	);
	const list = async (args: object) => {
		const response = await client.callTool("list_mailboxes", args);
		assert.ok(isSpecType.CallToolResult(response));
		const result = MailboxesOutputSchema.parse(response.structuredContent);
		assert.ok("mailboxes" in result);
		return result;
	};
	const first = await list({ limit: 5 });
	assert.deepEqual(
		first.mailboxes.map((mailbox) => [
			mailbox.path,
			mailbox.allowedByReadPolicy,
		]),
		[
			["INBOX", true],
			["Sent", true],
			["Spam", true],
			["Trash", true],
			["Archive", false],
		],
	);
	assert.equal(first.nextOffset, 5);
	const second = await list({ limit: 2, offset: 5 });
	assert.deepEqual(
		second.mailboxes.map((mailbox) => mailbox.path),
		["Folders/Box-00", "Folders/Box-01"],
	);

	const allowed = await list({ allowedOnly: true });
	assert.deepEqual(
		allowed.mailboxes.map((mailbox) => mailbox.path),
		["INBOX", "Sent", "Spam", "Trash"],
	);
	assert.equal(allowed.nextOffset, null);
});

test("mailbox lists show which inbox actions policy grants in each readable mailbox", async (t) => {
	const { client, fake, policy, policyFile } = await fixture(t, [
		"list_mailboxes",
		"manage_message",
	]);
	fake.mailboxes.set("Archive", []);
	fake.mailboxes.set("Drafts", []);
	fake.mailboxes.set("Folders/Private", []);
	await saveReadPolicy(
		{
			...policy,
			allowedMailboxes: ["INBOX", "Archive", "Drafts"],
			inboxWrites: {
				mode: "enabled",
				actions: ["archive", "star"],
				mailboxes: ["INBOX", "Archive", "Drafts"],
			},
		},
		policyFile,
	);
	const response = await client.callTool("list_mailboxes", {});
	assert.ok(isSpecType.CallToolResult(response));
	const result = MailboxesOutputSchema.parse(response.structuredContent);
	assert.ok("mailboxes" in result);
	const actions = Object.fromEntries(
		result.mailboxes.map((mailbox) => [
			mailbox.path,
			mailbox.allowedInboxActions,
		]),
	);
	assert.deepEqual(actions, {
		Archive: ["archive", "star"],
		Drafts: [],
		"Folders/Private": [],
		INBOX: ["archive", "star"],
	});

	const current = JSON.parse(await readFile(policyFile, "utf8"));
	await saveReadPolicy(
		{ ...current, allowedTools: ["list_mailboxes"] },
		policyFile,
	);
	const withoutTool = MailboxesOutputSchema.parse(
		(
			(await client.callTool("list_mailboxes", {})) as {
				structuredContent: unknown;
			}
		).structuredContent,
	);
	assert.ok("mailboxes" in withoutTool);
	assert.ok(
		withoutTool.mailboxes.every(
			(mailbox) => mailbox.allowedInboxActions.length === 0,
		),
		"actions need the manage_message grant",
	);
});

test("an empty text-filtered search suggests the sender and date fallback", async (t) => {
	const { client } = await fixture(t);
	const search = async (args: object) => {
		const response = await client.callTool("search_messages", {
			mailbox: "INBOX",
			starred: true,
			...args,
		});
		assert.ok(isSpecType.CallToolResult(response));
		const page = SearchOutputSchema.parse(response.structuredContent);
		assert.ok(page.status === "ok");
		assert.equal(page.messages.length, 0);
		return page;
	};
	assert.match(
		(await search({ subject: "order" })).hint ?? "",
		/from with since\/before instead and classify the candidates with batch_get_messages\./,
	);
	assert.equal((await search({ from: "shop@example.com" })).hint, undefined);
});

test("search summaries and message reads report how many attachments a message has", async (t) => {
	const { client, fake } = await fixture(t, ["search_messages", "get_message"]);
	const newest = fake.mailboxes.get("INBOX")?.at(-1);
	assert.ok(newest);
	newest.bodyStructure = {
		type: "multipart/mixed",
		childNodes: [
			{ type: "text/plain", part: "1", size: 7 },
			{
				type: "application/pdf",
				part: "2",
				size: 12,
				disposition: "attachment",
				dispositionParameters: { filename: "invoice.pdf" },
			},
		],
	};
	const response = await client.callTool("search_messages", {
		mailbox: "INBOX",
		limit: 2,
	});
	assert.ok(isSpecType.CallToolResult(response));
	const page = SearchOutputSchema.parse(response.structuredContent);
	assert.ok(page.status === "ok" && page.projection === "summary");
	assert.deepEqual(
		page.messages.map((message) => message.attachmentCount),
		[1, undefined],
		"an uninspected structure reports no count",
	);
	const read = await client.callTool("get_message", {
		mailbox: "INBOX",
		uid: newest.uid,
		uidValidity: page.messages[0]?.uidValidity,
	});
	assert.ok(isSpecType.CallToolResult(read));
	const message = GetMessageOutputSchema.parse(read.structuredContent);
	assert.ok("attachmentCount" in message);
	assert.equal(message.attachmentCount, 1);
});

test("message and thread bodies omit invisible preview padding", async (t) => {
	const { client, fake } = await fixture(t, ["get_message", "get_thread"]);
	const padding = "\u034F \u200C \u00A0".repeat(300);
	fake.mailboxes.set("INBOX", [
		fixtureMessage(1, { text: `Preview line ${padding}\r\nActual body` }),
	]);
	const identity = { mailbox: "INBOX", uid: 1, uidValidity: "7" };
	const read = await client.callTool("get_message", identity);
	assert.ok(isSpecType.CallToolResult(read));
	const message = GetMessageOutputSchema.parse(read.structuredContent);
	assert.ok("text" in message);
	assert.equal(message.text.trim(), "Preview line \nActual body");
	assert.equal(message.textPage.totalChars, message.text.length);

	const threaded = await client.callTool("get_thread", {
		...identity,
		includeText: true,
	});
	assert.ok(isSpecType.CallToolResult(threaded));
	assert.ok(!/[\u034F\u200C]/.test(JSON.stringify(threaded.structuredContent)));
});

test("search guidance names no reading tool when the session offers none", async (t) => {
	const { client } = await fixture(t, ["search_messages"]);
	const { result: listed } = await client.request("tools/list", {});
	assert.ok(!/batch_get_messages|get_message/.test(JSON.stringify(listed)));
	const response = await client.callTool("search_messages", {
		mailbox: "INBOX",
		starred: true,
		subject: "order",
	});
	assert.ok(isSpecType.CallToolResult(response));
	const page = SearchOutputSchema.parse(response.structuredContent);
	assert.ok(page.status === "ok");
	assert.match(page.hint ?? "", /since\/before instead\.$/);
});

test("search guidance names only a reading tool this session offers", async (t) => {
	const { client } = await fixture(t, ["search_messages", "get_message"]);
	const { result: listed } = await client.request("tools/list", {});
	assert.ok(!JSON.stringify(listed).includes("batch_get_messages"));
	const response = await client.callTool("search_messages", {
		mailbox: "INBOX",
		starred: true,
		subject: "order",
	});
	assert.ok(isSpecType.CallToolResult(response));
	const page = SearchOutputSchema.parse(response.structuredContent);
	assert.ok(page.status === "ok");
	assert.match(page.hint ?? "", /classify the candidates with get_message\./);
});

function htmlMessage(uid: number, html: string, headers = "") {
	const message = fixtureMessage(uid);
	const source = Buffer.from(
		`From: trusted@example.com\r\nMessage-ID: <message-${uid}@example.com>\r\n${headers}Content-Type: text/html; charset=utf-8\r\n\r\n${html}`,
	);
	return { ...message, source, size: source.length };
}

test("search covers several allowed mailboxes in one call and names a disallowed one", async (t) => {
	const { client, fake, policy, policyFile } = await fixture(t);
	await saveReadPolicy(
		{ ...policy, allowedMailboxes: ["INBOX", "Archive"] },
		policyFile,
	);
	fake.mailboxes.set("INBOX", [fixtureMessage(1), fixtureMessage(3)]);
	fake.mailboxes.set("Archive", [
		fixtureMessage(2),
		fixtureMessage(4, { sender: "denied@example.com" }),
	]);
	const response = await client.callTool("search_messages", {
		mailboxes: ["INBOX", "Archive"],
	});
	assert.ok(isSpecType.CallToolResult(response));
	const page = SearchOutputSchema.parse(response.structuredContent);
	assert.ok(page.status === "ok" && page.projection === "summary");
	assert.deepEqual(
		page.messages.map(({ mailbox, uid }) => [mailbox, uid]),
		[
			["INBOX", 3],
			["Archive", 2],
			["INBOX", 1],
		],
	);
	assert.deepEqual(page.withheld, { senderPolicy: 1 });
	assert.equal(page.nextCursor, null);

	const searches = fake.searches.length;
	const denied = await client.callTool("search_messages", {
		mailboxes: ["INBOX", "Private"],
	});
	assert.ok(isSpecType.CallToolResult(denied));
	assert.equal(denied.isError, true);
	const error = ToolErrorSchema.parse(denied.structuredContent).error;
	assert.equal(error.code, "POLICY_DENIED");
	assert.match(error.message, /Mailbox Private is not allowed/);
	assert.equal(fake.searches.length, searches, "refused before any search");

	const both = await client.callTool("search_messages", {
		mailbox: "INBOX",
		mailboxes: ["Archive"],
	});
	assert.equal((both as { isError?: boolean }).isError, true);
});

test("summaries and reads report unread and leave out \\Recent", async (t) => {
	const { client, fake } = await fixture(t, [
		"search_messages",
		"get_message",
		"get_thread",
	]);
	fake.mailboxes.set("INBOX", [
		{ ...fixtureMessage(1), flags: new Set(["\\Recent"]) },
		{
			...fixtureMessage(2),
			flags: new Set(["\\Recent", "\\Seen", "\\Flagged"]),
		},
	]);
	const search = SearchOutputSchema.parse(
		(
			(await client.callTool("search_messages", { mailbox: "INBOX" })) as {
				structuredContent: unknown;
			}
		).structuredContent,
	);
	assert.ok(search.status === "ok" && search.projection === "summary");
	assert.deepEqual(
		search.messages.map(({ uid, flags, unread }) => [uid, flags, unread]),
		[
			[2, ["\\Seen", "\\Flagged"], false],
			[1, [], true],
		],
	);
	const read = GetMessageOutputSchema.parse(
		(
			(await client.callTool("get_message", {
				mailbox: "INBOX",
				uid: 1,
				uidValidity: "7",
			})) as { structuredContent: unknown }
		).structuredContent,
	);
	assert.ok("unread" in read);
	assert.equal(read.unread, true);
	assert.deepEqual(read.flags, []);
	const thread = ThreadOutputSchema.parse(
		(
			(await client.callTool("get_thread", {
				mailbox: "INBOX",
				uid: 2,
				uidValidity: "7",
			})) as { structuredContent: unknown }
		).structuredContent,
	);
	assert.ok("messages" in thread);
	assert.equal(thread.messages[0]?.unread, false);
	assert.deepEqual(thread.messages[0]?.flags, ["\\Seen", "\\Flagged"]);
});

test("HTML bodies carry stable link markers that get_message_links resolves", async (t) => {
	const { client, fake } = await fixture(t, [
		"get_message",
		"batch_get_messages",
	]);
	const paragraphs = Array.from(
		{ length: 120 },
		(_, index) =>
			`<p>Item ${index} <a href="https://track.example.com/r?id=${index}&amp;campaign=${"x".repeat(40)}">details</a></p>`,
	).join("");
	fake.mailboxes.set("INBOX", [
		htmlMessage(
			1,
			`<div style="display:none">Weekly picks</div><a href="https://track.example.com/logo"><img src="https://img.example.com/logo.png"></a><p>Weekly picks</p>${paragraphs}<p>See https://shop.example.com/all and footnote [2]</p>`,
		),
	]);
	const identity = { mailbox: "INBOX", uid: 1, uidValidity: "7" };
	const read = async (args: object) => {
		const response = await client.callTool("get_message", {
			...identity,
			...args,
		});
		assert.ok(isSpecType.CallToolResult(response));
		const page = GetMessageOutputSchema.parse(response.structuredContent);
		assert.ok("textPage" in page);
		return page;
	};
	const parts: string[] = [];
	let offset: number | null = 0;
	while (offset !== null) {
		const page = await read({ textOffset: offset, textLimit: 1_000 });
		parts.push(page.text);
		assert.equal(page.linkCount, 121, "linkCount covers the whole message");
		assert.equal("links" in page, false);
		assert.equal("linksOmitted" in page, false);
		offset = page.textPage.nextOffset;
	}
	const text = parts.join("");
	assert.ok(
		text.startsWith("Weekly picks\n\nItem 0 details [2]"),
		"the logo link without alt text has no marker",
	);
	assert.ok(text.includes("Item 7 details [9]"));
	assert.ok(!text.includes("track.example.com"));
	assert.ok(
		text.endsWith("See https://shop.example.com/all and footnote \\[2]"),
	);
	assert.equal(text.match(/Weekly picks/g)?.length, 1);
	assert.equal(
		(await read({ links: "inline" })).text,
		(await read({})).text,
		"an older client's links argument is ignored like any unknown key",
	);

	const links = async (args: object) => {
		const response = await client.callTool("get_message_links", {
			...identity,
			...args,
		});
		assert.ok(isSpecType.CallToolResult(response));
		return MessageLinksOutputSchema.parse(response.structuredContent);
	};
	assert.deepEqual(await links({ numbers: [9, 1, 500] }), {
		...identity,
		linkCount: 121,
		links: [
			{ n: 1, text: "image", url: "https://track.example.com/logo" },
			{
				n: 9,
				text: "details",
				url: `https://track.example.com/r?id=7&campaign=${"x".repeat(40)}`,
				context: "Item 6 details [8] Item 7 details [9]",
			},
		],
		unknownNumbers: [500],
		nextOffset: null,
	});
	const all: number[] = [];
	let next: number | null = 0;
	while (next !== null) {
		const page = await links({ offset: next });
		assert.ok("links" in page);
		all.push(...page.links.map(({ n }) => n));
		next = page.nextOffset;
	}
	assert.deepEqual(
		all,
		Array.from({ length: 121 }, (_, index) => index + 1),
	);

	const batch = BatchReadSchema.parse(
		(
			(await client.callTool("batch_get_messages", {
				messages: [identity],
				textLimit: 1_000,
			})) as { structuredContent: unknown }
		).structuredContent,
	);
	const item = batch.items[0];
	assert.ok(item?.kind === "found");
	assert.equal(
		item.message.text,
		parts[0],
		"the batch page is the first get_message page",
	);
	assert.equal(item.message.linkCount, 121);
});

test("a plain-text body has no markers and no links", async (t) => {
	const { client, fake } = await fixture(t, ["get_message"]);
	const text = "Download https://example.com/invoice?id=1 [1]\nThanks";
	fake.mailboxes.set("INBOX", [fixtureMessage(1, { text })]);
	const identity = { mailbox: "INBOX", uid: 1, uidValidity: "7" };
	const page = GetMessageOutputSchema.parse(
		(
			(await client.callTool("get_message", identity)) as {
				structuredContent: unknown;
			}
		).structuredContent,
	);
	assert.ok("text" in page);
	assert.equal(page.text, text);
	assert.equal(page.linkCount, undefined);
	const links = await client.callTool("get_message_links", {
		...identity,
		numbers: [1],
	});
	assert.ok(isSpecType.CallToolResult(links));
	assert.equal(links.isError, undefined);
	assert.deepEqual(links.structuredContent, {
		...identity,
		linkCount: 0,
		links: [],
		unknownNumbers: [1],
		nextOffset: null,
	});
});

test("get_message_links authorizes exactly like get_message", async (t) => {
	const { client, fake } = await fixture(t, ["get_message"]);
	fake.mailboxes.set("INBOX", [
		htmlMessage(1, '<a href="https://example.com/a">A</a>'),
		fixtureMessage(2, { sender: "denied@example.com" }),
	]);
	for (const identity of [
		{ mailbox: "INBOX", uid: 2, uidValidity: "7" },
		{ mailbox: "INBOX", uid: 1, uidValidity: "8" },
		{ mailbox: "INBOX", uid: 99, uidValidity: "7" },
		{ mailbox: "Private", uid: 1, uidValidity: "7" },
	]) {
		const read = await client.callTool("get_message", identity);
		const links = await client.callTool("get_message_links", identity);
		assert.ok(isSpecType.CallToolResult(read));
		assert.ok(isSpecType.CallToolResult(links));
		assert.equal(read.isError, true, JSON.stringify(identity));
		assert.equal(links.isError, true);
		assert.deepEqual(
			ToolErrorSchema.parse(links.structuredContent),
			ToolErrorSchema.parse(read.structuredContent),
		);
	}
});

test("get_message_links is offered with any tool that returns bodies, and only then", async (t) => {
	for (const [tools, offered] of [
		[["get_message"], true],
		[["batch_get_messages"], true],
		[["get_thread"], true],
		[["search_messages", "list_attachments"], false],
	] as const) {
		const { client, fake } = await fixture(t, [...tools]);
		fake.mailboxes.set("INBOX", [
			htmlMessage(1, '<a href="https://example.com/a">A</a>'),
		]);
		const listed = await client.request("tools/list", {});
		assert.ok(isSpecType.ListToolsResult(listed.result));
		assert.equal(
			listed.result.tools.some((tool) => tool.name === "get_message_links"),
			offered,
			tools.join(","),
		);
		if (offered) {
			const response = await client.callTool("get_message_links", {
				mailbox: "INBOX",
				uid: 1,
				uidValidity: "7",
			});
			assert.ok(isSpecType.CallToolResult(response));
			assert.deepEqual(
				(response.structuredContent as { links: unknown }).links,
				[{ n: 1, text: "A", url: "https://example.com/a" }],
			);
		}
	}
});

test("thread messages report attachment counts and hide Bridge internal references", async (t) => {
	const { client, fake } = await fixture(t, ["get_thread", "get_message"]);
	const root = fixtureMessage(1);
	const reply = fixtureMessage(2, {
		references: ["<message-1@example.com> <abc123@protonmail.internalid>"],
	});
	reply.bodyStructure = {
		type: "multipart/mixed",
		childNodes: [
			{ type: "text/plain", part: "1", size: 7 },
			{
				type: "application/pdf",
				part: "2",
				size: 12,
				disposition: "attachment",
				dispositionParameters: { filename: "invoice.pdf" },
			},
		],
	};
	root.bodyStructure = { type: "text/plain", size: 7 };
	fake.mailboxes.set("INBOX", [root, reply]);
	const response = await client.callTool("get_thread", {
		mailbox: "INBOX",
		uid: 1,
		uidValidity: "7",
	});
	const thread = ThreadOutputSchema.parse(
		(response as { structuredContent: unknown }).structuredContent,
	);
	assert.ok("messages" in thread);
	assert.deepEqual(
		thread.messages.map(({ uid, attachmentCount, references }) => [
			uid,
			attachmentCount,
			references,
		]),
		[
			[1, 0, []],
			[2, 1, ["<message-1@example.com>"]],
		],
	);
	const read = GetMessageOutputSchema.parse(
		(
			(await client.callTool("get_message", {
				mailbox: "INBOX",
				uid: 2,
				uidValidity: "7",
			})) as { structuredContent: unknown }
		).structuredContent,
	);
	assert.ok("references" in read);
	assert.deepEqual(read.references, ["<message-1@example.com>"]);
});

test("thread bodies carry link markers that get_message_links resolves", async (t) => {
	const { client, fake } = await fixture(t, ["get_thread"]);
	fake.mailboxes.set("INBOX", [
		htmlMessage(
			1,
			'<p>Read <a href="https://track.example.com/a">this</a></p><p><a href="https://track.example.com/pay"><img src="https://img.example.com/pay.png" alt="Pay now"></a></p>',
		),
	]);
	const response = await client.callTool("get_thread", {
		mailbox: "INBOX",
		uid: 1,
		uidValidity: "7",
		includeText: true,
	});
	const thread = ThreadOutputSchema.parse(
		(response as { structuredContent: unknown }).structuredContent,
	);
	assert.ok("messages" in thread);
	const message = thread.messages[0];
	assert.ok(message?.bodyStatus === "included");
	assert.equal(message.text, "Read this [1]\n\n[image: Pay now] [2]");
	assert.equal(message.linkCount, 2);
	const links = MessageLinksOutputSchema.parse(
		(
			(await client.callTool("get_message_links", {
				mailbox: message.mailbox,
				uid: message.uid,
				uidValidity: message.uidValidity,
			})) as { structuredContent: unknown }
		).structuredContent,
	);
	assert.ok("links" in links);
	assert.deepEqual(links.links, [
		{
			n: 1,
			text: "this",
			url: "https://track.example.com/a",
			context: "Read this [1]",
		},
		{ n: 2, text: "Pay now", url: "https://track.example.com/pay" },
	]);
});

test("thread messages leave out Bridge internal IDs and repeated external IDs", async (t) => {
	const { client, fake } = await fixture(t, ["get_thread"]);
	const withBridgeIds = (
		message: ReturnType<typeof fixtureMessage>,
		ids: string,
	) => {
		const headers = `${message.headers?.toString().trimEnd()}\r\n${ids}\r\n\r\n`;
		return { ...message, headers: Buffer.from(headers) };
	};
	fake.mailboxes.set("INBOX", [
		withBridgeIds(
			fixtureMessage(1),
			"X-Pm-Internal-Id: internal-1\r\nX-Pm-External-Id: <message-1@example.com>",
		),
		withBridgeIds(
			fixtureMessage(2, { references: ["<message-1@example.com>"] }),
			"X-Pm-Internal-Id: internal-2\r\nX-Pm-External-Id: <external-2@example.com>",
		),
	]);
	const response = await client.callTool("get_thread", {
		mailbox: "INBOX",
		uid: 2,
		uidValidity: "7",
	});
	const raw = (response as { structuredContent: { messages: object[] } })
		.structuredContent;
	assert.equal(raw.messages.length, 2);
	for (const message of raw.messages)
		assert.ok(!("bridgeInternalId" in message));
	const thread = ThreadOutputSchema.parse(raw);
	assert.ok("messages" in thread);
	assert.deepEqual(
		thread.messages.map(({ uid, bridgeExternalId }) => [uid, bridgeExternalId]),
		[
			[1, undefined],
			[2, "<external-2@example.com>"],
		],
	);
	assert.ok(!("bridgeExternalId" in (raw.messages[0] ?? {})));
});

test('mailboxes: "allowed" searches every selectable allowed mailbox and binds cursors to that set', async (t) => {
	const { client, fake, policy, policyFile } = await fixture(t);
	await saveReadPolicy(
		{ ...policy, allowedMailboxes: ["INBOX", "Archive", "Folders", "Later"] },
		policyFile,
	);
	fake.mailboxes.set("INBOX", [fixtureMessage(1), fixtureMessage(4)]);
	fake.mailboxes.set("Archive", [fixtureMessage(2), fixtureMessage(3)]);
	fake.mailboxes.set("Folders", []);
	fake.mailboxes.set("Spam", [fixtureMessage(5)]);
	const search = async (args: object) => {
		const response = await client.callTool("search_messages", args);
		assert.ok(isSpecType.CallToolResult(response));
		return SearchOutputSchema.parse(response.structuredContent);
	};
	const first = await search({ mailboxes: "allowed", limit: 2 });
	assert.ok(first.status === "ok" && first.projection === "summary");
	assert.deepEqual(
		first.messages.map(({ mailbox, uid }) => [mailbox, uid]),
		[
			["INBOX", 4],
			["Archive", 3],
		],
	);
	assert.ok(first.nextCursor);
	const second = await search({
		mailboxes: "allowed",
		limit: 2,
		cursor: first.nextCursor,
	});
	assert.ok(second.status === "ok" && second.projection === "summary");
	assert.deepEqual(
		second.messages.map(({ mailbox, uid }) => [mailbox, uid]),
		[
			["Archive", 2],
			["INBOX", 1],
		],
		"Spam is not allowed, Folders cannot be selected and Later does not exist",
	);

	const explicit = await search({
		mailboxes: ["Archive", "INBOX"],
		limit: 2,
		cursor: first.nextCursor,
	});
	assert.ok(explicit.status === "error");
	assert.equal(explicit.error.code, "INVALID_INPUT");
	assert.match(explicit.error.message, /Search cursor is invalid/);

	fake.mailboxes.set("Later", []);
	const changed = await search({
		mailboxes: "allowed",
		limit: 2,
		cursor: first.nextCursor,
	});
	assert.ok(
		changed.status === "error",
		"a new allowed mailbox invalidates the cursor",
	);
	assert.equal(changed.error.code, "INVALID_INPUT");

	const neither = await client.callTool("search_messages", {});
	assert.equal((neither as { isError?: boolean }).isError, true);
	assert.match(JSON.stringify(neither), /\\"allowed\\"/);
	assert.doesNotMatch(JSON.stringify(neither), /\ball\b/);

	await saveReadPolicy({ ...policy, allowedMailboxes: ["Gone"] }, policyFile);
	const none = await search({ mailboxes: "allowed" });
	assert.ok(none.status === "error");
	assert.equal(none.error.code, "POLICY_DENIED");

	const many = Array.from({ length: 101 }, (_, index) => `Folder ${index}`);
	for (const path of many) fake.mailboxes.set(path, []);
	await saveReadPolicy({ ...policy, allowedMailboxes: many }, policyFile);
	const tooMany = await search({ mailboxes: "allowed" });
	assert.ok(tooMany.status === "error");
	assert.equal(tooMany.error.code, "INVALID_INPUT");
	assert.match(tooMany.error.message, /more than the 100/);
});

test("get_message_links keeps link schemes, explains generic links and returns List-Unsubscribe", async (t) => {
	const { client, fake } = await fixture(t, ["get_message"]);
	fake.mailboxes.set("INBOX", [
		htmlMessage(
			1,
			'<p>Questions? Write to <a href="mailto:help@example.com?subject=Order">our help desk</a>.</p><p>To stop these emails click <a href="https://example.com/unsub?u=1">here</a>.</p>',
			"List-Unsubscribe: <mailto:unsubscribe@example.com?subject=stop>,\r\n <https://example.com/unsub?u=1>, <ftp://example.com/x>\r\n",
		),
		htmlMessage(2, "<p>No list header</p>"),
	]);
	const call = async (uid: number) => {
		const response = await client.callTool("get_message_links", {
			mailbox: "INBOX",
			uid,
			uidValidity: "7",
		});
		assert.ok(isSpecType.CallToolResult(response));
		return MessageLinksOutputSchema.parse(response.structuredContent);
	};
	assert.deepEqual(await call(1), {
		mailbox: "INBOX",
		uid: 1,
		uidValidity: "7",
		linkCount: 2,
		links: [
			{
				n: 1,
				text: "our help desk",
				url: "mailto:help@example.com?subject=Order",
			},
			{
				n: 2,
				text: "here",
				url: "https://example.com/unsub?u=1",
				context: "To stop these emails click here [2].",
			},
		],
		nextOffset: null,
		listUnsubscribe: [
			"mailto:unsubscribe@example.com?subject=stop",
			"https://example.com/unsub?u=1",
		],
	});
	const plain = await call(2);
	assert.ok("links" in plain);
	assert.equal(plain.listUnsubscribe, undefined);
	const read = GetMessageOutputSchema.parse(
		(
			(await client.callTool("get_message", {
				mailbox: "INBOX",
				uid: 1,
				uidValidity: "7",
			})) as { structuredContent: unknown }
		).structuredContent,
	);
	assert.ok("text" in read);
	assert.equal(
		"listUnsubscribe" in read,
		false,
		"get_message does not return it",
	);
});
