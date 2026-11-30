import { mkdirSync } from 'node:fs';
import path from 'path';
import { CompactDay } from "./CompactDay";
import { Utils } from '@cmts-dev/carmentis-sdk-core';

const DB_FILE_IDENTIFIER = 0x00000000;
const ENDLESS_DIRECTORY_NAME = 'endless';

/**
 * Handles a 32-bit file identifier, built from the 32-bit encoded expiration day and microblock hash:
 * - the range 0x00000000 - 0x000EFFFF is reserved for special uses (only 0x00000000 is currently
 *   used to identify the database file in a snapshot)
 * - the range 0x000F0000 - 0xFEFFFFFF is used for files with an expiration day
 * - the range 0xFF000000 - 0xFF0000FF is used for files with endless storage
 * - the range 0xFF000100 - 0xFFFFFFFF is currently not used
 */
export class FileIdentifier {
    private id: number;

    constructor(id: number) {
        this.id = id;
    }

    static dbFileIdentifier() {
        return new FileIdentifier(DB_FILE_IDENTIFIER);
    }

    static fromKey(key: Uint8Array) {
        if (key.length !== 4) {
            throw new Error(`cannot create FileIdentifier from key of size ${key.length} (expected 4 bytes)`);
        }
        const id = key.reduce((t, n) => t * 0x100 + n, 0);
        return new FileIdentifier(id);
    }

    static fromExpirationDayAndHash(expirationDay: number, hash: Uint8Array) {
        let id: number;
        if (expirationDay) {
            const date = new Date(expirationDay * 1000);
            const compactDay = CompactDay.fromDate(date);
            id = compactDay.getValue();
        }
        else {
            id = (0xff000000 | hash[0]) >>> 0;
        }
        return new FileIdentifier(id);
    }

    getId() {
        return this.id;
    }

    getIdAsHexa() {
        return Utils.numberToHexa(this.id, 8);
    }

    hasExpirationDay() {
        return this.id < 0xff000000;
    }

    isDbFileIdentifier() {
        return this.id === DB_FILE_IDENTIFIER;
    }

    getKey() {
        return new Uint8Array(Utils.intToByteArray(this.id, 4));
    }

    getDayTimestamp() {
        if (this.hasExpirationDay()) {
            const [ year, month, day ] = this.getYearMonthDay();
            const date = new Date(Date.UTC(year, month - 1, day));
            return date.getTime() / 1000;
        }
        return Infinity;
    }

    getDateAsString() {
        if (!this.hasExpirationDay()) {
            throw new Error('attempt to get date of a FileIdentifier without an expiration day');
        }
        const [ year, month, day ] = this.getYearMonthDay();
        const yearStr = year.toString(10);
        const monthStr = month.toString(10).padStart(2, '0');
        const dayStr = day.toString(10).padStart(2, '0');
        return yearStr + monthStr + dayStr;
    }

    getRelativePath() {
        if (this.hasExpirationDay()) {
            const date = this.getDateAsString();
            return {
                directory: date.slice(0, -4),
                filename: date,
            };
        }
        return {
            directory: ENDLESS_DIRECTORY_NAME,
            filename: (this.id & 0xff).toString(16).padStart(2, '0'),
        }
    }

    getFilePath(rootPath: string): string {
        const { directory, filename } = this.getRelativePath();

        // we ensure that the directory exists
        const directoryPath = path.join(rootPath, directory);
        mkdirSync(directoryPath, { recursive: true });

        // we return the file path
        const filePath = path.join(directoryPath, filename + '.bin');
        return filePath;
    }

    private getYearMonthDay() {
        if (!this.hasExpirationDay()) {
            throw new Error('attempt to extract year, month, day of a FileIdentifier without an expiration day');
        }
        const compactDay = new CompactDay(this.id);
        return compactDay.toYearMonthDay();
    }
}
