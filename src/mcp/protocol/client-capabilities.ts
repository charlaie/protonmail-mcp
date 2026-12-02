import {
	CLIENT_CAPABILITIES_META_KEY,
	isSpecType,
	type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { MailError } from "@/shared/mail-error.js";
import type { ToolRegistry } from "./tool-registry.js";

const FormElicitationSchema = z.object({ form: z.object({}) });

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

/**
 * Approval prompts need an explicit `elicitation.form` declaration. A bare or
 * URL-only per-request declaration is refused rather than assumed to render
 * forms. The SDK rewrites a bare declaration to `form` while parsing the stdio
 * initialization handshake, so that path cannot tell the two apart.
 */
export function supportsFormElicitation(
	capabilities: ReturnType<typeof requestClientCapabilities>,
) {
	return FormElicitationSchema.safeParse(capabilities?.elicitation).success;
}
