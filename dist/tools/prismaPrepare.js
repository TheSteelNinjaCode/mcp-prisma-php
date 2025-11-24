import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ensurePrismaPhpProject } from "../utils/project.js";
import { safeExec } from "../utils/exec.js";
// ✅ Prisma PHP supports only these three:
const ProviderEnum = z.enum(["postgresql", "mysql", "sqlite"]);
const InputShape = {
    provider: ProviderEnum.optional(),
    dbUrl: z.string().min(1).optional(),
    updateEnv: z.boolean().optional(),
    updateSchemaProvider: z.boolean().optional(),
    migrate: z.boolean().optional(),
    migrateName: z.string().min(1).optional(),
    dbPush: z.boolean().optional(),
    generate: z.boolean().optional(),
    extraMigrateArgs: z.array(z.string()).optional(),
    extraGenerateArgs: z.array(z.string()).optional(),
};
const InputObject = z.object(InputShape);
/* ───────────────── helpers ───────────────── */
function readEnv(envPath) {
    if (!fs.existsSync(envPath))
        return {};
    const text = fs.readFileSync(envPath, "utf8");
    const out = {};
    for (const line of text.split(/\r?\n/)) {
        const m = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
        if (!m || typeof m[1] === "undefined" || typeof m[2] === "undefined")
            continue;
        const key = m[1].trim();
        let val = m[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        out[key] = val;
    }
    return out;
}
function writeEnvValue(envPath, key, value) {
    let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
    const line = `${key}="${value}"`;
    if (new RegExp(`^${key}=`, "m").test(text)) {
        text = text.replace(new RegExp(`^${key}=.*$`, "m"), line);
    }
    else {
        if (text && !text.endsWith("\n"))
            text += "\n";
        text += line + "\n";
    }
    fs.writeFileSync(envPath, text, "utf8");
}
function inferProviderFromUrl(url) {
    if (!url)
        return undefined;
    const lower = url.toLowerCase();
    if (lower.startsWith("file:"))
        return "sqlite";
    if (lower.startsWith("postgresql://"))
        return "postgresql";
    if (lower.startsWith("mysql://"))
        return "mysql";
    return undefined;
}
function urlMatchesProvider(url, provider) {
    const lower = url.toLowerCase();
    if (provider === "sqlite")
        return lower.startsWith("file:");
    if (provider === "postgresql")
        return lower.startsWith("postgresql://");
    if (provider === "mysql")
        return lower.startsWith("mysql://");
    return false;
}
/**
 * Prisma: Ensure prisma.config.ts exists with proper structure
 */
function ensurePrismaConfig(root) {
    const configPath = path.join(root, "prisma.config.ts");
    if (!fs.existsSync(configPath)) {
        const defaultConfig = `import { defineConfig, env } from "prisma/config";
import "dotenv/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: env("DATABASE_URL"),
  },
});
`;
        fs.writeFileSync(configPath, defaultConfig, "utf8");
        return true; // created
    }
    return false; // already exists
}
/**
 * Extract the current provider from schema.prisma
 */
function getSchemaProvider(schemaPath) {
    if (!fs.existsSync(schemaPath))
        return undefined;
    const src = fs.readFileSync(schemaPath, "utf8");
    const dsRe = /datasource\s+db\s*{\s*([\s\S]*?)\s*}/m;
    const match = src.match(dsRe);
    if (!match)
        return undefined;
    const body = match[1];
    const providerMatch = body?.match(/provider\s*=\s*["']([^"']+)["']/);
    if (!providerMatch)
        return undefined;
    const val = providerMatch[1];
    if (val === "postgresql" || val === "mysql" || val === "sqlite") {
        return val;
    }
    return undefined;
}
/**
 * Prisma: Update only the provider in schema.prisma
 * (url is now configured in prisma.config.ts, not schema.prisma)
 */
function syncDatasourceProvider(schemaPath, provider) {
    if (!fs.existsSync(schemaPath)) {
        throw new Error(`schema.prisma not found at ${schemaPath}`);
    }
    const src = fs.readFileSync(schemaPath, "utf8");
    const dsRe = /(datasource\s+db\s*{\s*)([\s\S]*?)(\s*})/m;
    if (!dsRe.test(src)) {
        throw new Error(`Could not find 'datasource db { ... }' block in ${schemaPath}`);
    }
    const updated = src.replace(dsRe, (_full, open, body, close) => {
        // Remove existing provider line
        let cleaned = body.replace(/^\s*provider\s*=\s*["'][^"']*["']\s*$(\r?\n)?/gm, "");
        // Remove url line if it exists (legacy from Prisma v6)
        cleaned = cleaned.replace(/^\s*url\s*=\s*.+$(\r?\n)?/gm, "");
        // Detect indentation from remaining lines
        const indentMatch = cleaned.match(/^\s*(?=\S)/m);
        const indent = indentMatch ? indentMatch[0] : "  ";
        const providerLine = `${indent}provider = "${provider}"\n`;
        // Avoid extra blank lines at top
        cleaned = cleaned.replace(/^\s*(\r?\n)?/, "");
        return `${open}${providerLine}${cleaned}${close}`;
    });
    fs.writeFileSync(schemaPath, updated, "utf8");
}
function hasMigrations(prismaDir) {
    const mDir = path.join(prismaDir, "migrations");
    if (!fs.existsSync(mDir))
        return false;
    const entries = fs
        .readdirSync(mDir)
        .filter((d) => fs.statSync(path.join(mDir, d)).isDirectory());
    return entries.length > 0;
}
/* ───────────────── tool ───────────────── */
export function registerPrismaPrepare(server, ctx) {
    server.registerTool("pp.prisma.prepare", {
        title: "Prepare database (Prisma)",
        description: "Checks prisma enabled, ensures prisma.config.ts exists, aligns provider + env URL, updates schema, runs migrate/db push, then ppo generate.",
        inputSchema: InputShape,
    }, async (raw) => {
        const args = InputObject.parse(raw);
        try {
            // 0) Verify Prisma PHP project and feature flag
            ensurePrismaPhpProject(ctx);
            const prismaEnabled = ctx.CONFIG?.prisma === true;
            if (!prismaEnabled) {
                return {
                    isError: true,
                    content: [
                        {
                            type: "text",
                            text: 'Prisma ORM is disabled in prisma-php.json (expected `"prisma": true`).\n' +
                                "Action: run `pp.project.update` to enable Prisma.\n" +
                                "Tip: confirm flags via `pp.config.describe`.",
                        },
                    ],
                };
            }
            const root = ctx.ROOT;
            const prismaDir = path.join(root, "prisma");
            const schemaPath = path.join(prismaDir, "schema.prisma");
            const envPath = path.join(root, ".env");
            const updateEnv = args.updateEnv ?? !!args.provider;
            // 1) ENV + provider resolution
            const env = readEnv(envPath);
            const urlInEnv = args.dbUrl ?? env.DATABASE_URL;
            let provider = args.provider ?? inferProviderFromUrl(urlInEnv);
            if (!provider && updateEnv)
                provider = "sqlite";
            const steps = [];
            // Ensure DATABASE_URL exists in .env
            if (!urlInEnv) {
                if (updateEnv) {
                    if (!provider) {
                        return {
                            isError: true,
                            content: [
                                {
                                    type: "text",
                                    text: "Provider is unknown and .env has no DATABASE_URL. Pass { provider } or { dbUrl }.",
                                },
                            ],
                        };
                    }
                    if (provider === "sqlite") {
                        const defaultSqlite = "file:./prisma/dev.db";
                        writeEnvValue(envPath, "DATABASE_URL", defaultSqlite);
                        steps.push(`.env: set DATABASE_URL="${defaultSqlite}"`);
                    }
                    else {
                        return {
                            isError: true,
                            content: [
                                {
                                    type: "text",
                                    text: `DATABASE_URL is missing. Provide a valid URL for ${provider}, ` +
                                        `e.g. postgresql://user:pass@localhost:5432/mydb?schema=public`,
                                },
                            ],
                        };
                    }
                }
                else {
                    return {
                        isError: true,
                        content: [
                            {
                                type: "text",
                                text: 'DATABASE_URL is missing in .env. Re-run with { updateEnv: true } or provide { dbUrl: "…" }.',
                            },
                        ],
                    };
                }
            }
            else {
                // URL exists — ensure it matches provider
                if (!provider)
                    provider = inferProviderFromUrl(urlInEnv);
                if (!provider) {
                    return {
                        isError: true,
                        content: [
                            {
                                type: "text",
                                text: "Unable to infer provider from DATABASE_URL. Pass `provider`.",
                            },
                        ],
                    };
                }
                if (!urlMatchesProvider(urlInEnv, provider)) {
                    if (updateEnv && provider === "sqlite") {
                        const defaultSqlite = "file:./prisma/dev.db";
                        writeEnvValue(envPath, "DATABASE_URL", defaultSqlite);
                        steps.push(`.env: corrected DATABASE_URL to "${defaultSqlite}" for sqlite`);
                    }
                    else {
                        const want = provider === "sqlite"
                            ? "file:./prisma/dev.db"
                            : provider === "postgresql"
                                ? "postgresql://user:pass@localhost:5432/mydb?schema=public"
                                : "mysql://user:pass@localhost:3306/mydb";
                        return {
                            isError: true,
                            content: [
                                {
                                    type: "text",
                                    text: `DATABASE_URL "${urlInEnv}" doesn't match provider "${provider}". ` +
                                        `Expected: ${want}\n` +
                                        `Fix .env or pass the correct { dbUrl }`,
                                },
                            ],
                        };
                    }
                }
            }
            // 2) Prisma v7: Ensure prisma.config.ts exists
            const configCreated = ensurePrismaConfig(root);
            if (configCreated) {
                steps.push("prisma.config.ts: created with datasource.url = env('DATABASE_URL')");
            }
            // 3) Update schema.prisma provider if requested
            if (args.updateSchemaProvider !== false) {
                if (!provider) {
                    return {
                        isError: true,
                        content: [
                            {
                                type: "text",
                                text: "Provider could not be resolved to update schema.prisma.",
                            },
                        ],
                    };
                }
                syncDatasourceProvider(schemaPath, provider);
                steps.push(`schema.prisma: set provider="${provider}" (url in prisma.config.ts)`);
            }
            // 4) CRITICAL: Verify provider sync before running migrate
            const schemaProvider = getSchemaProvider(schemaPath);
            if (schemaProvider && schemaProvider !== provider) {
                return {
                    isError: true,
                    content: [
                        {
                            type: "text",
                            text: `❌ Provider mismatch!\n` +
                                `  • schema.prisma has: "${schemaProvider}"\n` +
                                `  • DATABASE_URL expects: "${provider}"\n\n` +
                                `Run with { updateSchemaProvider: true } to sync them, or fix manually.`,
                        },
                    ],
                };
            }
            if (!schemaProvider) {
                return {
                    isError: true,
                    content: [
                        {
                            type: "text",
                            text: "Could not detect provider in schema.prisma. Please add a datasource block.",
                        },
                    ],
                };
            }
            // 5) migrate or db push
            const doMigrate = args.migrate !== false && !args.dbPush;
            const doDbPush = !!args.dbPush;
            if (doDbPush) {
                const extra = Array.isArray(args.extraMigrateArgs)
                    ? args.extraMigrateArgs
                    : [];
                const cmd = ["npx", "-y", "prisma", "db", "push", ...extra].join(" ");
                const r = safeExec(cmd, root);
                if (!r.ok)
                    return {
                        isError: true,
                        content: [{ type: "text", text: r.message }],
                    };
                steps.push("prisma db push: completed");
            }
            else if (doMigrate) {
                const firstRun = !hasMigrations(prismaDir);
                const migrateName = args.migrateName ?? (firstRun ? "init" : undefined);
                const extra = Array.isArray(args.extraMigrateArgs)
                    ? args.extraMigrateArgs
                    : [];
                // Note: --create-db flag removed in Prisma v7
                const cmd = [
                    "npx",
                    "-y",
                    "prisma",
                    "migrate",
                    "dev",
                    ...(migrateName ? ["--name", migrateName] : []),
                    ...extra,
                ].join(" ");
                const r = safeExec(cmd, root);
                if (!r.ok)
                    return {
                        isError: true,
                        content: [{ type: "text", text: r.message }],
                    };
                steps.push(`prisma migrate dev: completed${migrateName ? ` (name: ${migrateName})` : ""}`);
            }
            // 6) generate PHP classes
            if (args.generate !== false) {
                const extra = Array.isArray(args.extraGenerateArgs)
                    ? args.extraGenerateArgs
                    : [];
                const cmd = ["npx", "-y", "ppo", "generate", ...extra].join(" ");
                const r = safeExec(cmd, root);
                if (!r.ok)
                    return {
                        isError: true,
                        content: [{ type: "text", text: r.message }],
                    };
                steps.push("ppo generate: completed");
            }
            const summary = [
                `✅ Prisma v7 preparation complete`,
                `Provider: ${provider}`,
                `Config: prisma.config.ts (datasource.url)`,
                `Schema: ${path.relative(root, schemaPath)} (provider only)`,
                `Env: ${path.relative(root, envPath)} (DATABASE_URL)`,
                "",
                "Steps performed:",
                ...steps.map((s) => `  • ${s}`),
            ].join("\n");
            return { content: [{ type: "text", text: summary }] };
        }
        catch (e) {
            return {
                isError: true,
                content: [{ type: "text", text: e?.message ?? String(e) }],
            };
        }
    });
}
//# sourceMappingURL=prismaPrepare.js.map