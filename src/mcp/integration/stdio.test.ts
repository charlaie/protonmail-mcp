import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	CLIENT_CAPABILITIES_META_KEY,
	CLIENT_INFO_META_KEY,
	isJSONRPCErrorResponse,
	isJSONRPCResponse,
	isSpecType,
	type JSONRPCResultResponse,
	PROTOCOL_VERSION_META_KEY,
	parseJSONRPCMessage,
	SERVER_INFO_META_KEY,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { SearchMessagesSchema } from "@/bridge/imap/reading/requests.js";
import { SendEmailSchema } from "@/mail/sending/requests.js";
import { createReadPolicy } from "@/policy/schema.js";
import { saveReadPolicy } from "@/policy/store.js";
import { ToolNameSchema } from "@/policy/tools.js";
import { ToolErrorSchema } from "@/shared/mail-error.js";
import type { TestProtocolVersion } from "./test-client.js";

for (const protocolVersion of ["2025-11-25", "2026-07-28"] as const) {
	test(
		`stdio ${protocolVersion} loads the explicit JSON config and rechecks tool grants`,
		{
			timeout: 10_000,
		},
		(t) => checkStdio(t, protocolVersion),
	);
}

async function checkStdio(
	t: TestContext,
	protocolVersion: TestProtocolVersion,
) {
	const clientInfo = { name: "regression-test", version: "1" };
	const modern = protocolVersion === "2026-07-28";
	const directory = await mkdtemp(join(tmpdir(), "protonmail-stdio-"));
	const entry = fileURLToPath(new URL("../../index.js", import.meta.url));
	const env = { ...process.env };
	for (const key of Object.keys(env))
		if (key.startsWith("PROTONMAIL_")) delete env[key];
	const configPath = join(directory, "config.json");
	const policyFile = join(directory, "policy.json");
	const policy = createReadPolicy({
		bridgeUser: "fixture@example.com",
		allowedMailboxes: ["INBOX"],
		allowedTools: ToolNameSchema.options,
	});
	await saveReadPolicy(policy, policyFile);
	await writeFile(
		configPath,
		JSON.stringify({
			version: 1,
			bridge: { user: "fixture@example.com", password: "fixture-password" },
			storage: {
				policyFile,
				operationsDirectory: join(directory, "operations"),
			},
		}),
	);
	const child = spawn(
		process.execPath,
		[entry, "serve", "--config", configPath],
		{
			cwd: directory,
			env,
			stdio: "pipe",
		},
	);
	const childClosed = once(child, "close");
	const lines = createInterface({ input: child.stdout });
	let stderr = "";
	child.stderr.on("data", (data) => {
		stderr += data.toString();
	});
	t.after(async () => {
		lines.close();
		child.kill();
		await childClosed;
		await rm(directory, { recursive: true, force: true });
	});
	let nextId = 0;
	function request(
		method: string,
		params?: object,
	): Promise<JSONRPCResultResponse> {
		const id = ++nextId;
		const requestParams = modern
			? {
					...params,
					_meta: {
						[PROTOCOL_VERSION_META_KEY]: protocolVersion,
						[CLIENT_INFO_META_KEY]: clientInfo,
						[CLIENT_CAPABILITIES_META_KEY]: {},
					},
				}
			: params;
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				cleanup();
				reject(new Error(`Timed out waiting for ${method}. ${stderr}`));
			}, 3000);
			function cleanup() {
				clearTimeout(timeout);
				lines.off("line", receive);
				child.off("exit", exited);
			}
			function exited() {
				cleanup();
				reject(new Error(`Server exited. ${stderr}`));
			}
			function receive(line: string) {
				try {
					const message = parseJSONRPCMessage(JSON.parse(line));
					if (!isJSONRPCResponse(message) || message.id !== id) return;
					cleanup();
					if (isJSONRPCErrorResponse(message))
						reject(new Error(message.error.message));
					else resolve(message);
				} catch (error) {
					cleanup();
					reject(error);
				}
			}
			lines.on("line", receive);
			child.once("exit", exited);
			child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, method, params: requestParams })}\n`,
			);
		});
	}
	let reportedVersion: string;
	if (modern) {
		const { result } = await request("server/discover");
		assert.ok(isSpecType.DiscoverResult(result));
		assert.ok(result.supportedVersions.includes(protocolVersion));
		const info = z
			.object({ version: z.string() })
			.parse(result._meta?.[SERVER_INFO_META_KEY]);
		reportedVersion = info.version;
	} else {
		const initialized = await request("initialize", {
			protocolVersion,
			capabilities: {},
			clientInfo,
		});
		assert.ok(isSpecType.InitializeResult(initialized.result));
		reportedVersion = initialized.result.serverInfo.version;
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
		);
	}
	const listed = await request("tools/list");
	assert.ok(isSpecType.ListToolsResult(listed.result));
	const tools = listed.result.tools;
	assert.deepEqual(
		listed.result.tools.map((tool) => tool.name).sort(),
		[
			"batch_get_messages",
			"create_draft",
			"create_mailbox",
			"create_reply_draft",
			"delete_draft",
			"edit_draft",
			"forward_email",
			"get_attachment",
			"get_draft",
			"get_draft_operation",
			"get_inbox_capabilities",
			"get_inbox_operation",
			"get_message",
			"get_message_links",
			"get_send_operation",
			"get_thread",
			"list_attachments",
			"list_draft_operations",
			"list_inbox_operations",
			"list_mailboxes",
			"list_send_operations",
			"manage_message",
			"reconcile_draft_operation",
			"reconcile_inbox_operation",
			"reconcile_send_operation",
			"retry_draft_cleanup",
			"retry_send_cleanup",
			"search_messages",
			"send_draft",
			"send_email",
		].sort(),
	);
	assert.ok(listed.result.tools.every((tool) => tool.outputSchema));
	for (const name of [
		"create_draft",
		"create_reply_draft",
		"forward_email",
		"manage_message",
	]) {
		const advertised: (typeof tools)[number] | undefined = tools.find(
			(candidate) => candidate.name === name,
		);
		assert.ok(advertised);
		assert.ok(advertised.inputSchema.required?.includes("operationId"));
		assert.equal(advertised.annotations?.idempotentHint, true);
	}
	const editDraft = listed.result.tools.find(
		(tool) => tool.name === "edit_draft",
	);
	assert.ok(editDraft);
	// Some hosts replace top-level unions with free text and drop variants.
	for (const tool of listed.result.tools) {
		assert.equal(tool.inputSchema.type, "object", tool.name);
		for (const keyword of ["anyOf", "oneOf", "allOf"])
			assert.equal(keyword in tool.inputSchema, false, tool.name);
	}
	const editInput = editDraft.inputSchema;
	assert.deepEqual([...(editInput.required ?? [])].sort(), [
		"expectedRevision",
		"operationId",
	]);
	for (const field of ["draftId", "uid", "uidValidity", "text", "subject"])
		assert.ok(editInput.properties?.[field], field);
	const createMailbox = listed.result.tools.find(
		(tool) => tool.name === "create_mailbox",
	);
	assert.deepEqual(
		z
			.object({ enum: z.array(z.string()) })
			.parse(createMailbox?.inputSchema.properties?.kind).enum,
		["folder", "label"],
	);
	assert.equal(editDraft.annotations?.idempotentHint, true);
	const getDraft = listed.result.tools.find(
		(tool) => tool.name === "get_draft",
	);
	assert.equal(getDraft?.annotations?.readOnlyHint, true);
	for (const name of ["retry_draft_cleanup", "retry_send_cleanup"]) {
		const advertised: (typeof tools)[number] | undefined = tools.find(
			(candidate) => candidate.name === name,
		);
		assert.equal(advertised?.annotations?.destructiveHint, true);
	}
	const getMessage = listed.result.tools.find(
		(tool) => tool.name === "get_message",
	);
	assert.ok(getMessage);
	assert.ok(getMessage.outputSchema);
	assert.ok(getMessage.inputSchema.required?.includes("uidValidity"));
	const getAttachment = listed.result.tools.find(
		(tool) => tool.name === "get_attachment",
	);
	assert.ok(getAttachment);
	assert.ok(getAttachment.inputSchema.required?.includes("uidValidity"));
	assert.ok(getAttachment.inputSchema.required?.includes("attachmentId"));
	assert.equal(getAttachment.inputSchema.required?.includes("format"), false);
	assert.equal(getAttachment.inputSchema.properties?.format, undefined);
	assert.equal(getAttachment.annotations?.readOnlyHint, true);
	await rm(policyFile);
	for (const name of ["list_attachments", "get_attachment"]) {
		const result = await request("tools/call", {
			name,
			arguments: {
				mailbox: "INBOX",
				uid: 1,
				uidValidity: "7",
				...(name === "get_attachment" ? { attachmentId: "2" } : {}),
			},
		});
		assert.ok(isSpecType.CallToolResult(result.result));
		assert.equal(result.result.isError, true);
		assert.match(JSON.stringify(result.result.content), /setup/);
	}
	const denied = await request("tools/call", {
		name: "search_messages",
		arguments: { mailbox: "INBOX" },
	});
	assert.ok(isSpecType.CallToolResult(denied.result));
	assert.equal(denied.result.isError, true);
	assert.ok(JSON.stringify(denied.result.content).includes("setup"));
	assert.equal(
		ToolErrorSchema.parse(denied.result.structuredContent).error.code,
		"POLICY_NOT_CONFIGURED",
	);
	const invalidFormat = await request("tools/call", {
		name: "get_attachment",
		arguments: {
			mailbox: "INBOX",
			uid: 1,
			uidValidity: "7",
			attachmentId: "2",
			format: "base64",
		},
	});
	assert.ok(isSpecType.CallToolResult(invalidFormat.result));
	assert.equal(invalidFormat.result.isError, true);
	assert.match(JSON.stringify(invalidFormat.result.content), /format/);
	await saveReadPolicy(policy, policyFile);
	const invalid = spawnSync(
		process.execPath,
		[entry, "bridge:search", "--config", configPath],
		{
			cwd: directory,
			env,
			encoding: "utf8",
		},
	);
	assert.equal(invalid.status, 1);
	assert.ok(invalid.stderr.includes("mailbox"));
	const help = spawnSync(process.execPath, [entry, "--help"], {
		cwd: directory,
		env,
		encoding: "utf8",
	});
	assert.equal(help.status, 0);
	assert.ok(help.stdout.includes("bridge:search <mailbox> [query]"));
	const version = spawnSync(process.execPath, [entry, "--version"], {
		cwd: directory,
		env,
		encoding: "utf8",
	});
	assert.equal(version.status, 0);
	assert.equal(version.stdout.trim(), reportedVersion);
}

test("schemas reject invalid date ranges and unsafe headers before contacting Bridge", () => {
	assert.equal(
		SearchMessagesSchema.safeParse({
			mailbox: "INBOX",
			since: "2026-10-05",
			before: "2026-10-05",
		}).success,
		false,
	);
	assert.equal(
		SendEmailSchema.safeParse({
			operationId: "bca519ee-fd56-480a-9b47-d1d90d9fa1c7",
			to: "person@example.com",
			subject: "Subject\r\nBcc: injected@example.com",
			text: "Body",
		}).success,
		false,
	);
	assert.equal(
		SendEmailSchema.safeParse({
			operationId: "bca519ee-fd56-480a-9b47-d1d90d9fa1c7",
			to: "person@example.com",
			subject: "Subject",
			text: "x".repeat(100_001),
		}).success,
		false,
	);
});
