import { describe, expect, it } from "vitest";
import { parseAccounts } from "../src/accounts";

describe("parseAccounts", () => {
	it("maps aliases to lowercased emails", () => {
		expect(parseAccounts('{"personal":"Alex.Personal@example.com","professional":"alex.work@example.com"}')).toEqual({
			personal: "alex.personal@example.com",
			professional: "alex.work@example.com",
		});
	});

	it.each([
		["not JSON", "personal=x@y"],
		["an array", '["x@y.example"]'],
		["a non-string email", '{"personal":1}'],
		["an email without @", '{"personal":"nobody"}'],
		["an alias with odd characters", '{"per sonal":"x@y.example"}'],
		["no accounts", "{}"],
	])("rejects %s", (_, value) => {
		expect(() => parseAccounts(value)).toThrow(/ACCOUNTS/);
	});
});
