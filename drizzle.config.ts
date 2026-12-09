// Generates the SDK's own migrations from its schema (`bun run db:generate`). They ship in the package and the SDK
// applies them itself, recorded in their own table, before a bot's migrations run.
import { defineConfig } from "drizzle-kit";
export default defineConfig({ dialect: "sqlite", schema: "./src/storage/schema.ts", out: "./src/storage/migrations" });
