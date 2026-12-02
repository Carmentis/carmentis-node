import fs from 'node:fs';
import { access, readdir, mkdir, open, rm } from 'node:fs/promises';
import path from 'path';
import { SnapshotDataCopyManager } from '../snapshots/SnapshotDataCopyManager';
import { DbInterface } from '../database/DbInterface';
import {Microblock, Utils} from '@cmts-dev/carmentis-sdk-core';
import { FileIdentifier } from './FileIdentifier';
import { getLogger } from '@logtape/logtape';
import { IStorage } from './IStorage';

export enum MicroblockReadingMode {
    READ_FULL = 0,
    READ_HEADER = 1,
    READ_BODY = 2,
}

export class Storage implements IStorage {
    private db: DbInterface;
    private path: string;
    private static logger = getLogger(['node', 'storage', Storage.name]);
    private logger = Storage.logger;

    constructor(db: DbInterface, path: string) {
        this.db = db;
        this.path = path;
    }

    getPath() {
        return this.path;
    }

    async getFilesWithExpirationDayBefore(dayTimestamp: number) {
        const rootEntries = await readdir(this.path, { withFileTypes: true });
        const dirRegex = /^\d{4}$/;
        const fileRegex = /^(\d{4})(\d{2})(\d{2})\.bin$/;
        const list: string[] = [];

        for (const rootEntry of rootEntries) {
            if (!rootEntry.isDirectory() || !dirRegex.test(rootEntry.name)) {
                continue;
            }
            const subPath = path.join(this.path, rootEntry.name);
            const subEntries = await readdir(subPath, { withFileTypes: true });
            for (const subEntry of subEntries) {
                if (!subEntry.isFile() || !fileRegex.test(subEntry.name)) {
                    continue;
                }
                const [ year, month, day ] = (subEntry.name.match(fileRegex) || []).slice(1).map(Number);
                const expirationDate = new Date(Date.UTC(year, month - 1, day));
                const expirationDay = Math.floor(expirationDate.getTime() / 1000);

                if(expirationDay < dayTimestamp) {
                    const filePath = path.join(subPath, subEntry.name);
                    list.push(filePath);
                }
            }
        }
        return list;
    }

    /**
     * Deletes all microblock directories and files.
     * This should be called when and ONLY WHEN InitChain is triggered.
     */
    async clear() {
        this.logger.debug(`Clearing storage at '${this.path}'`);
        await rm(this.path, { recursive: true, force: true });
    }

    /**
     * Copies from a microblock file to a buffer.
     * This is used by snapshots.
     */
    async copyFileToBuffer(
        fileIdentifier: FileIdentifier,
        buffer: Uint8Array,
        bufferOffset: number,
        fileOffset: number,
        size: number,
    ) {
        const copyManager = new SnapshotDataCopyManager();
        const filePath = fileIdentifier.getFilePath(this.path);

        await copyManager.copyFileToBuffer(filePath, buffer, bufferOffset, fileOffset, size);
    }

    /**
     * Copies from a buffer to a microblock file.
     * This is used by snapshots.
     */
    async copyBufferToFile(
        fileIdentifier: FileIdentifier,
        buffer: Uint8Array,
        bufferOffset: number,
        fileOffset: number,
        size: number,
    ) {
        const copyManager = new SnapshotDataCopyManager();
        const filePath = fileIdentifier.getFilePath(this.path);

        await copyManager.copyBufferToFile(filePath, buffer, bufferOffset, fileOffset, size);
    }

    /**
     * Reads a full microblock from its hash.
     */
    async readFullMicroblock(hash: Uint8Array) {
        const serializedMicroblock = await this.readMicroblock(hash);
        return serializedMicroblock;
    }

    /**
     * Reads a microblock header from its hash.
     * TODO: This is quite inefficient, especially if the caller is unserializing the data again. Refactor?
     */
    async readSerializedMicroblockHeader(hash: Uint8Array) {
        const serializedMicroblock = await this.readMicroblock(hash);
        if (serializedMicroblock === undefined) return undefined;
        const microblock = Microblock.loadFromSerializedMicroblock(serializedMicroblock);
        const { headerData } = microblock.serialize();
        return headerData;
    }

    /**
     * Reads a microblock body from its hash.
     * TODO: This is quite inefficient, especially if the caller is unserializing the data again. Refactor?
     */
    async readSerializedMicroblockBody(hash: Uint8Array) {
        const serializedMicroblock = await this.readMicroblock(hash);
        if (serializedMicroblock === undefined) return undefined;
        const microblock = Microblock.loadFromSerializedMicroblock(serializedMicroblock);
        const { bodyData } = microblock.serialize();
        return bodyData;
    }

    /**
     * Reads a microblock from its hash.
     */
    private async readMicroblock(hash: Uint8Array): Promise<Uint8Array | undefined> {
        const storageInfo = await this.db.getMicroblockStorage(hash);
        if (!storageInfo) {
            this.logger.info(`Storage info not found in DB for microblock ${Utils.binaryToHexa(hash)}: returning undefined`)
            return undefined
        }

        const fileIdentifier = new FileIdentifier(storageInfo.fileIdentifier);
        const filePath = fileIdentifier.getFilePath(this.path);

        try {
            const handle = await open(filePath, 'r');
            const offset = storageInfo.offset;
            const size = storageInfo.size;
            const dataBuffer = new Uint8Array(size);
            const rd = await handle.read(dataBuffer, 0, size, offset);
            if (rd.bytesRead < size) {
                throw new Error(`PANIC - encountered end of file while reading microblock file ${filePath}`);
            }
            await handle.close();
            return dataBuffer
        } catch (error) {
            this.logger.error("{error}", {error});
            return undefined;
        }
    }

    async writeTransactions(
        fileIdentifier: FileIdentifier,
        expectedFileSizeBeforeWriting: number,
        transactions: Uint8Array[],
    ) {
        const filePath = fileIdentifier.getFilePath(this.path);
        const directoryPath = path.dirname(filePath);

        try {
            await access(directoryPath, fs.constants.F_OK);
        } catch (error) {
            this.logger.debug(`Creating directory '${directoryPath}'`);
            await mkdir(directoryPath, { recursive: true });
        }

        this.logger.debug(`Opening file ${filePath} for writing`)
        let handle;
        let isNewFile = false;

        try {
            handle = await open(filePath, 'r+');
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                handle = await open(filePath, 'w+');
                isNewFile = true;
            } else {
                throw err;
            }
        }

        try {
            const stats = await handle.stat();
            const fileSize = stats.size;
            const info = `size in DB is ${expectedFileSizeBeforeWriting}, actual size is ${fileSize}`;

            if (fileSize < expectedFileSizeBeforeWriting) {
                throw new Error(
                    `PANIC - '${filePath}' is smaller than expected (${info})`,
                );
            }
            else if (fileSize > expectedFileSizeBeforeWriting) {
                this.logger.warn(`'${filePath}' is bigger than expected (${info})`);
                this.logger.warn(`the node may have been stopped before the last DB commit`);
                this.logger.warn('applying file truncation');
                await handle.truncate(expectedFileSizeBeforeWriting);
            }

            let position = expectedFileSizeBeforeWriting;

            for (const tx of transactions) {
                this.logger.debug(`Writing ${tx.length} bytes to ${filePath}`);
                await handle.write(tx, 0, tx.length, position);
                position += tx.length;
            }
            await handle.sync();
            this.logger.debug(`Writing on ${filePath} done`)
        } catch (error) {
            this.logger.error("{e}", {e: error});
            throw new Error(`PANIC - Inconsistent node state`);
        }
        finally {
            await handle.close();
        }

        if (isNewFile) {
            // fsync of parent directory, to persist the new file entry
            const parentDir = path.dirname(filePath);
            const dirHandle = await open(parentDir, 'r');
            try {
                await dirHandle.sync();
            } catch (error) {
                this.logger.debug(`failed to fsync directory '${parentDir}' (this is expected on Windows)`);
            } finally {
                await dirHandle.close();
            }
        }
    }
}
