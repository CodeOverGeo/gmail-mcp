import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				// Test-only stand-ins for the required secrets.
				bindings: {
					GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
					GOOGLE_CLIENT_SECRET: "test-client-secret",
					COOKIE_ENCRYPTION_KEY: "test-cookie-key",
					TOKEN_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
				},
			},
		}),
	],
	test: {
		include: ["test/**/*.test.ts"],
		coverage: {
			provider: "istanbul",
			include: ["src/**/*.ts"],
			reporter: ["text", "html"],
		},
	},
});
