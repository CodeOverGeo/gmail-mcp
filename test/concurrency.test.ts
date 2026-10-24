import { describe, expect, it } from "vitest";
import { mapLimit } from "../src/concurrency";

describe("mapLimit", () => {
	it("preserves input order", async () => {
		const out = await mapLimit([30, 10, 20], 2, async (ms, i) => {
			await new Promise((r) => setTimeout(r, ms));
			return `${i}:${ms}`;
		});
		expect(out).toEqual(["0:30", "1:10", "2:20"]);
	});

	it("never runs more than the limit at once", async () => {
		let running = 0;
		let peak = 0;
		await mapLimit(Array.from({ length: 25 }, (_, i) => i), 10, async () => {
			running++;
			peak = Math.max(peak, running);
			await new Promise((r) => setTimeout(r, 1));
			running--;
		});
		expect(peak).toBe(10);
	});

	it("handles an empty list", async () => {
		expect(await mapLimit([], 10, async () => 1)).toEqual([]);
	});

	it("rejects with the first error", async () => {
		await expect(
			mapLimit([1, 2, 3], 2, async (n) => {
				if (n === 2) throw new Error("boom");
				return n;
			}),
		).rejects.toThrow("boom");
	});
});
