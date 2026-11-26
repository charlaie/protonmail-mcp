import {
	CLIENT_CAPABILITIES_META_KEY,
	isSpecType,
	type ServerContext,
} from "@modelcontextprotocol/server";
import { MailError } from "@/shared/mail-error.js";
import type { ToolRegistry } from "./tool-registry.js";

/** Request capabilities take precedence over the stdio session handshake. */
export function requestClientCapabilities(
	server: ToolRegistry,
	ctx: ServerContext,
) {
	const envelope = ctx.mcpReq.envelope;
	if (!envelope || !(CLIENT_CAPABILITIES_META_KEY in envelope)) {
		return server.server.getClientCapabilities();
	}

	const capabilities = envelope[CLIENT_CAPABILITIES_META_KEY];
	if (!isSpecType.ClientCapabilities(capabilities))
		throw new MailError(
			"INVALID_INPUT",
			"Invalid per-request MCP client capabilities.",
			"safe",
		);
	return capabilities;
}
