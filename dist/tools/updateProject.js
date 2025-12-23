import { z } from "zod";
import { ensurePrismaPhpProject } from "../utils/project.js";
import { spawnDetached, spawnExternalTerminalWindows } from "../utils/proc.js";
export function registerUpdateProject(server, ctx) {
    server.registerTool("pp.project.update", {
        title: "Update Prisma PHP project",
        description: `Launches \`npx pp update project\` to update the Prisma PHP project files.

**Non-Interactive Mode (-y flag):**
When \`nonInteractive: true\` is set, the command runs with the \`-y\` flag which:
- Skips all confirmation prompts
- Automatically uses all enabled options from \`prisma-php.json\` config
- Uses "latest" version unless a specific version is provided

**Use non-interactive mode when:**
- AI/automation needs to update the project without user input
- The project already has a valid \`prisma-php.json\` configuration
- You want to apply updates based on existing config settings

**Interactive mode (default):**
- Opens a new terminal window on Windows for user prompts
- Allows user to confirm changes and select options manually`,
        inputSchema: {
            nonInteractive: z
                .boolean()
                .optional()
                .describe("Run without prompts using -y flag. Uses prisma-php.json config values automatically. Recommended for AI-driven updates."),
            version: z
                .string()
                .optional()
                .describe("Specific version to update to (e.g., 'latest', 'v4-alpha', '1.2.3'). Only used when nonInteractive is true."),
        },
    }, async (args, _extra) => {
        try {
            ensurePrismaPhpProject(ctx);
            // Prefer an interactive terminal on Windows so the user can answer prompts.
            if (process.platform === "win32" && !args.nonInteractive) {
                const cmdLine = "npx pp update project";
                const r = spawnExternalTerminalWindows(cmdLine, ctx.ROOT);
                if (r.ok) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    message: "Opened external terminal for `pp update project`.",
                                    hint: "For automated/AI updates, use nonInteractive: true to run with -y flag.",
                                    cwd: ctx.ROOT,
                                }, null, 2),
                            },
                        ],
                    };
                }
                return {
                    isError: true,
                    content: [{ type: "text", text: r.message }],
                };
            }
            // Non-interactive or non-Windows: run detached with -y flag
            const cliArgs = ["pp", "update", "project"];
            if (args.nonInteractive) {
                cliArgs.push("-y");
                if (args.version) {
                    cliArgs.push(`@${args.version}`);
                }
            }
            const r2 = spawnDetached("npx", cliArgs, ctx.ROOT);
            if ("ok" in r2 && r2.ok) {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                message: args.nonInteractive
                                    ? "Launched `npx pp update project -y` (non-interactive mode). Config from prisma-php.json will be used automatically."
                                    : "Launched `npx pp update project` (detached). If interactive prompts are required, run in a terminal.",
                                pid: r2.pid,
                                cwd: ctx.ROOT,
                                nonInteractive: args.nonInteractive ?? false,
                                version: args.version ?? "latest",
                            }, null, 2),
                        },
                    ],
                };
            }
            return { isError: true, content: [{ type: "text", text: r2.message }] };
        }
        catch (e) {
            return {
                isError: true,
                content: [{ type: "text", text: e?.message ?? String(e) }],
            };
        }
    });
}
//# sourceMappingURL=updateProject.js.map