import { describe, expect, it } from "vitest";
import { verifiedIdentity } from "../src/id-token";
import { fakeIdToken, TEST_CLIENT_ID } from "./helpers";

describe("verifiedIdentity", () => {
	it("returns the subject and lowercased email from a valid token", () => {
		expect(verifiedIdentity(fakeIdToken({ email: "Alex.Personal@Example.com" }), TEST_CLIENT_ID)).toEqual({
			sub: "1234567890",
			email: "alex.personal@example.com",
		});
	});

	it("accepts both Google issuer spellings", () => {
		expect(verifiedIdentity(fakeIdToken({ iss: "accounts.google.com" }), TEST_CLIENT_ID)?.email).toBe("alex.personal@example.com");
	});

	it.each([
		["email_verified is false", { email_verified: false }],
		["email_verified is the string 'true'", { email_verified: "true" }],
		["email is missing", { email: undefined }],
		["sub is missing", { sub: undefined }],
		["the audience is another client", { aud: "someone-else.apps.googleusercontent.com" }],
		["the issuer is not Google", { iss: "https://evil.example" }],
		["the token has expired", { exp: Math.floor(Date.now() / 1000) - 600 }],
	])("returns null when %s", (_, claims) => {
		expect(verifiedIdentity(fakeIdToken(claims), TEST_CLIENT_ID)).toBeNull();
	});

	it.each(["", "not-a-jwt", "a.b.c", "a.%%%.c"])("returns null for a malformed token %j", (token) => {
		expect(verifiedIdentity(token, TEST_CLIENT_ID)).toBeNull();
	});
});
