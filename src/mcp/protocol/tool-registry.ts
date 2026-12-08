import type {
	CallToolResult,
	InputRequiredResult,
	McpServer,
	RegisteredTool,
	ServerContext,
} from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { ToolAccess } from "@/policy/access.js";
import type { ServerToolName } from "@/policy/tools.js";
import { errorResponse } from "./responses.js";

type ToolConfig<Input, Output> = Pick<
	RegisteredTool,
	"title" | "description" | "annotations" | "icons" | "_meta"
> & { inputSchema: z.ZodType<Input>; outputSchema: z.ZodType<Output> };

type ToolResult = CallToolResult | InputRequiredResult;

type ToolHandler<Input> = (
	input: Input,
	context: ServerContext,
) => ToolResult | Promise<ToolResult>;

/** Registers tools behind the account's tool policy and reports failures as tool errors. */
export class ToolRegistry {
	constructor(
		private readonly mcp: McpServer,
		private readonly access: Pick<ToolAccess, "visible" | "require">,
	) {}

	get server() {
		return this.mcp.server;
	}

	/** Whether this session lists the tool, so guidance never names a hidden one. */
	offers(name: ServerToolName) {
		return this.access.visible(name);
	}

	registerTool<Input, Output>(
		name: ServerToolName,
		config: ToolConfig<Input, Output>,
		handler: ToolHandler<Input>,
	) {
		const tool = this.mcp.registerTool(name, config, async (input, context) => {
			try {
				await this.access.require(name);
				return await handler(input, context);
			} catch (error) {
				return errorResponse(error);
			}
		});

		if (!this.access.visible(name)) tool.disable();
		return tool;
	}
}
