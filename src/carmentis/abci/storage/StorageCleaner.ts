import { SnapshotsManager } from "../snapshots/SnapshotsManager";
import { Storage } from "./Storage";
import { rm } from "node:fs/promises";
import { getLogger } from "@logtape/logtape";

export class StorageCleaner {
    private snapshotsManager: SnapshotsManager;
    private storage: Storage;

    private static logger = getLogger(['node', 'storage', StorageCleaner.name]);
    private logger = StorageCleaner.logger;

    constructor(snapshotsManager: SnapshotsManager, storage: Storage) {
        this.snapshotsManager = snapshotsManager;
        this.storage = storage;
    }

    /**
     * Removes expired data files.
     * This task is deferred if a snapshot is currently being created.
     * 
     * A data file may be deleted if the following conditions are both met:
     * - The data it contains has expired, i.e. its file identifier is less than the day timestamp.
     * - It is not referenced by any of the snapshots that this node still stores.
     *
     * @param dayTimestamp - the day timestamp of the block that triggered the call
     * @returns {null | number} - 'null' if the task was deferred, otherwise the number of deleted files
     */
    async removeExpiredDataFiles(dayTimestamp: number): Promise<null | number> {
        if (this.snapshotsManager.isSnapshotInProgress()) {
            return null;
        }

        const earliestSnapshotFileTimestamp = await this.getEarliestSnapshotFileTimestamp();
        this.logger.debug(`dayTimestamp = ${dayTimestamp}, earliestSnapshotFileTimestamp = ${earliestSnapshotFileTimestamp}`);

        const minimumTimestamp = Math.min(dayTimestamp, earliestSnapshotFileTimestamp);
        const minimumDate = new Date(minimumTimestamp * 1000).toISOString();
        this.logger.debug(`looking for data files to delete with expiration before ${minimumDate}`);

        const fileList = await this.storage.getFilesWithExpirationDayBefore(minimumTimestamp);
        this.logger.debug(`found ${fileList.length} data file(s) to delete`);

        for (const file of fileList) {
            this.logger.info(`Deleting expired data file: '${file}'`);
            await rm(file, { force: true });
        }
        return fileList.length;
    }

    /**
     * Look at the 'earliestFileDate' field in all stored snapshots and return the earliest date
     * as a timestamp. This may be 'Infinity' if endless storage is used for all files referenced
     * in the snapshots.
     */
    async getEarliestSnapshotFileTimestamp(): Promise<number> {
        const snapshotList = await this.snapshotsManager.getList();
        const snapshotFileTimestampList = snapshotList.map((entry) => {
            const dateStr = entry.metadata.earliestFileDate;
            if (!/^\d{8}$/.test(dateStr)) {
                return Infinity;
            }
            const year = Number(dateStr.slice(0, 4));
            const month = Number(dateStr.slice(4, 6));
            const day = Number(dateStr.slice(6));
            const date = new Date(Date.UTC(year, month - 1, day));
            return Math.floor(date.getTime() / 1000);
        });
        const earliestSnapshotFileTimestamp = Math.min(...snapshotFileTimestampList);
        return earliestSnapshotFileTimestamp;
    }
}
