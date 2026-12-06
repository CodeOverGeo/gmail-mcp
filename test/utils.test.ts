import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchUpstreamAuthToken } from "../src/utils";

const baseOptions = {
	clientId: "test-client-id",
	clientSecret: "test-client-secret",
	redirectUri: "https://mcp.example.com/callback",
	upstreamUrl: "https://oauth2.googleapis.com/token",
	grantType: "authorization_code",
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("fetchUpstreamAuthToken", () => {
	it("returns 400 without calling fetch when code is missing", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const [tokens, err] = await fetchUpstreamAuthToken({ ...baseOptions, code: undefined });
		expect(tokens).toBeNull();
		expect(err).not.toBeNull();
		expect(err!.status).toBe(400);
		expect(await err!.text()).toBe("Missing code");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("returns a generic 502 on a non-2xx upstream response", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("secret upstream error", { status: 400 }));

		const [tokens, err] = await fetchUpstreamAuthToken({ ...baseOptions, code: "auth-code" });
		expect(tokens).toBeNull();
		expect(err).not.toBeNull();
		expect(err!.status).toBe(502);
		const text = await err!.text();
		expect(text).toBe("Sign-in failed");
		expect(text).not.toContain("secret upstream error");
	});

	it("returns 502 when the upstream response omits access_token", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ token_type: "Bearer" }));

		const [tokens, err] = await fetchUpstreamAuthToken({ ...baseOptions, code: "auth-code" });
		expect(tokens).toBeNull();
		expect(err).not.toBeNull();
		expect(err!.status).toBe(502);
		expect(await err!.text()).toBe("Sign-in failed");
	});

	it("returns parsed tokens on success", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ access_token: "ya29.ok", expires_in: 3599, id_token: "id.jwt.sig" }),
		);

		const [tokens, err] = await fetchUpstreamAuthToken({ ...baseOptions, code: "auth-code" });
		expect(err).toBeNull();
		expect(tokens).toEqual({ access_token: "ya29.ok", expires_in: 3599, id_token: "id.jwt.sig" });
	});
});
