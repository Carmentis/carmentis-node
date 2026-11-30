export class CompactDay {
    private value: number;

    constructor(value: number) {
        this.value = value;

        // sanity check: is the (year, month, day) triplet consistent?
        const [ year, month, day ] = this.toYearMonthDay();
        const date = this.toDate();
        const normalizedYear = date.getUTCFullYear();
        const normalizedMonth = date.getUTCMonth() + 1;
        const normalizedDay = date.getUTCDate();
        if (normalizedYear !== year || normalizedMonth !== month || normalizedDay !== day) {
            throw new Error(`invalid triplet year=${year}, month=${month}, day=${day}`);
        }

        // sanity check: is the year consistent?
        if (year < 2026 || year > 9999) {
            throw new Error(`invalid year ${year}`);
        }
    }

    /**
     * replaces Utils.encodeDay()
     * NB: expects the month in [1..12], *not* 0-indexed
     */
    static fromYearMonthDay(year: number, month: number, day: number) {
        return new CompactDay(year << 9 | month << 5 | day);
    }

    /**
     * replaces Utils.dateToDay(), but now with UTC methods
     */
    static fromDate(date: Date) {
        const day = date.getUTCDate();
        const month = date.getUTCMonth() + 1;
        const year = date.getUTCFullYear();

        return CompactDay.fromYearMonthDay(year, month, day);
    }

    getValue() {
        return this.value;
    }

    /**
     * replaces Utils.decodeDay
     * NB: returns the month in [1..12], *not* 0-indexed
     */
    toYearMonthDay() {
        const day = this.value & 0x1F;
        const month = this.value >> 5 & 0xF;
        const year = this.value >>> 9;

        return [ year, month, day ];
    }

    /**
     * replaces Utils.dayToDate()
     */
    toDate() {
        const [ year, month, day ] = this.toYearMonthDay();
        return new Date(Date.UTC(year, month - 1, day));
    }
}
