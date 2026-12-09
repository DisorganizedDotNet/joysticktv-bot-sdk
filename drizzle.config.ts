// Generates the migrations for the SDK's own tables, used by its tests. A bot generates its own (these tables + the bot's).
import { defineConfig } from "drizzle-kit";
export default defineConfig({ dialect: "sqlite", schema: "./src/storage/schema.ts", out: "./test/migrations" });
