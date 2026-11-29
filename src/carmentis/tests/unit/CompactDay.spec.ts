import { CompactDay } from '../../abci/storage/CompactDay';
import { describe, it, expect } from 'vitest'

describe("CompactDay", () => {
    it("Should run the methods correctly", async () => {
        const compactDay = CompactDay.fromYearMonthDay(2026, 11, 29);
        expect(compactDay.getValue()).toEqual(2026 << 9 | 11 << 5 | 29);
        expect(compactDay.toYearMonthDay().join("/")).toEqual("2026/11/29");

        expect(() => CompactDay.fromYearMonthDay(2026, 0, 1)).toThrow();
        expect(() => CompactDay.fromYearMonthDay(2027, 2, 29)).toThrow();
        expect(() => CompactDay.fromYearMonthDay(2026, 11, 31)).toThrow();
        expect(() => CompactDay.fromYearMonthDay(1970, 1, 1)).toThrow();
        expect(() => CompactDay.fromYearMonthDay(10000, 1, 1)).toThrow();
    });
});
