import { readFileSync } from "node:fs";
import { z } from "zod";

const manifest = new URL("../../package.json", import.meta.url);
export const { version } = z
	.object({ version: z.string().min(1) })
	.parse(JSON.parse(readFileSync(manifest, "utf8")));
