import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { GoogleHandler } from "./google-handler";
import { createServer } from "./server";

// Context from the auth process (see ./utils), encrypted and stored in the
// auth token. Read it inside the server with `getMcpAuthContext()?.props`.
export type { Props } from "./utils";

export default new OAuthProvider({
	apiHandler: {
		fetch(request: Request, env: Env, ctx: ExecutionContext) {
			// Stateless: a fresh server per request, bound to this request's env.
			return createMcpHandler(() => createServer(env))(request, env, ctx);
		},
	},
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GoogleHandler as any,
	tokenEndpoint: "/token",
});
