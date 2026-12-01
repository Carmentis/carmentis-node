import fs from 'node:fs';
import path from 'path';
import crypto from 'node:crypto';
import stream from 'node:stream/promises';
import { NodeCrypto } from '../crypto/NodeCrypto';
import { access, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { LevelDb } from '../database/LevelDb';
import { Storage } from '../storage/Storage';
import { SnapshotDataCopyManager } from '../snapshots/SnapshotDataCopyManager';
import { SnapshotChunksFile } from '../snapshots/SnapshotChunksFile';
import { FileIdentifier } from '../storage/FileIdentifier';
import { FileEntry } from '../types/FileEntry';
import { Utils } from '@cmts-dev/carmentis-sdk-core';
import { getLogger } from '@logtape/logtape';
import {StoredSnapshot, StoredSnapshotSchema} from '../types/valibot/snapshots/StoredSnapshot';
import * as v from 'valibot';
import { NodeEncoder } from '../NodeEncoder';
import { LevelDbTable } from '../database/LevelDbTable';
import { MicroblockStorageObject } from '../types/MicroblockStorageObject';

type DbIterator = ReturnType<LevelDb['getDbIterator']>

const FORMAT = 3;
const DB_BATCH_SIZE = 1000;
const SNAPSHOT_PREFIX = 'snapshot-';
const CHUNKS_SUFFIX = '-chunks.bin';
const DB_SUFFIX = '-db.bin';
const JSON_SUFFIX = '.json';
const DB_DUMP_IN_PROGRESS_FILENAME = 'db-dump-in-progress.bin';
const IMPORTED_CHUNKS_FILENAME = 'imported-chunks.bin';

export class SnapshotsManager {
    private readonly db: LevelDb;
    private readonly path: string;
    private readonly chunkSize: number;
    private readonly logger = getLogger(['node', 'snapshots', SnapshotsManager.name]);
    private format: number;
    private snapshotInProgress: number;

    constructor(db: LevelDb, path: string, chunkSize: number) {
        this.db = db;
        this.path = path;
        this.chunkSize = chunkSize;
        this.snapshotInProgress = 0;
        this.format = FORMAT;
    }

    isSnapshotInProgress() {
        return this.snapshotInProgress > 0;
    }

    getFormat() {
        return this.format;
    }

    setFormat(format: number) {
        this.format = format;
    }

    private getConfiguration() {
        return {
            bytesPerKeyLength: 2,
            bytesPerValueLength: this.format >= 3 ? 3 : 2,
        }
    }

    /**
     * Keeps up to n of the most recent snapshots and deletes the rest.
     */
    async clear(n: number) {
        const list = await this.getList();

        list.sort((a, b) => b.height - a.height);

        while (list.length > n) {
            const entry = list.pop();
            if (entry !== undefined) {
                await rm(path.join(this.path, entry.metadata.jsonFile));
                await rm(path.join(this.path, entry.metadata.dbFile));
                await rm(path.join(this.path, entry.metadata.chunksFile));
                this.logger.info(`Removed snapshot for height ${entry.height}`);
            }
        }
    }

    /**
     * Decides whether the snapshot format should be accepted.
     * Called internally from OfferSnapshot.
     */
    isSnapshotFormatAccepted(format: number): boolean {
        return format === this.format;
    }

    /**
     * Gets the list of snapshots stored by this node.
     * Called internally from ListSnapshots.
     */
    async getList(): Promise<StoredSnapshot[]> {
        const entries = await this.getSnapshotEntriesFromDirectory();

        // FIXME: The '\\' before ${JSON_SUFFIX} is for the '.' of '.json' and is temporary.
        // Once we've switched to Node 24, we should use this cleaner and safer version:
        // const regex = new RegExp(`^${RegExp.escape(SNAPSHOT_PREFIX)}\\d{9}${RegExp.escape(JSON_SUFFIX)}$`);
        const regex = new RegExp(`^${SNAPSHOT_PREFIX}\\d{9}\\${JSON_SUFFIX}$`);
        const list: StoredSnapshot[] = [];

        for (const entry of entries) {
            if (!entry.isFile() || !regex.test(entry.name)) {
                continue;
            }

            const filePath = path.join(this.path, entry.name);

            try {
                const content = fs.readFileSync(filePath);
                const res = v.parse(StoredSnapshotSchema, JSON.parse(content.toString()));
                list.push(res);
            } catch (error) {
                this.logger.error(`{error}`, () => ({error}));
            }
        }
        return list;
    }

    /**
     * Gets a snapshot chunk stored by this node.
     * Called from LoadSnapshotChunk.
     */
    async getChunk(storage: Storage, height: number, index: number): Promise<Uint8Array> {
        this.logger.debug(`getChunk() with height = ${height}, index = ${index}`);

        const emptyBuffer = new Uint8Array();
        const jsonFilePath = path.join(this.path, this.getFilePrefix(height) + JSON_SUFFIX);
        let jsonData;

        try {
            const content = fs.readFileSync(jsonFilePath);
            jsonData = JSON.parse(content.toString());
        } catch (error) {
            this.logger.error(`{error}`, () => ({error}));
            return emptyBuffer;
        }

        if (jsonData.height != height) {
            this.logger.error('internal error: inconsistent height in JSON file');
            return emptyBuffer;
        }

        const chunksFilePath = path.join(this.path, this.getFilePrefix(height) + CHUNKS_SUFFIX);
        const chunksFile = new SnapshotChunksFile(chunksFilePath);
        const info = await chunksFile.getInformation();

        if (jsonData.chunks != info.chunksCount + 1) {
            this.logger.error(
                'internal error: number of chunks in JSON file and chunks file are inconsistent',
            );
            return emptyBuffer;
        }
        if (info.height != height) {
            this.logger.error('internal error: inconsistent height in chunks file');
            return emptyBuffer;
        }
        if (index < 0 || index >= info.chunksCount + 1) {
            this.logger.error(
                `requested chunk index ${index} is inconsistent (should be in 0 .. ${info.chunksCount})`,
            );
            return emptyBuffer;
        }

        if (index == 0) {
            return await chunksFile.getFullContent();
        }

        // compute the total chunk size
        let chunkSize = 0;

        // TODO replace chunk callback
        await chunksFile.processChunk(index - 1, async (obj: MicroblockStorageObject) => {
            chunkSize += obj.size;
        });

        if (chunkSize > this.chunkSize) {
            this.logger.error('internal error: chunk size is inconsistent');
            return emptyBuffer;
        }

        // allocate the buffer and load all parts
        const buffer = new Uint8Array(chunkSize);
        let bufferOffset = 0;

        await chunksFile.processChunk(
            index - 1,
            async (obj: MicroblockStorageObject) => {
                this.logger.debug(`getChunk() - processChunk callback with fileIdentifier: ${obj.fileIdentifier.getIdAsHexa()}, fileOffset: ${obj.offset}, size: ${obj.size}`);
                if (obj.fileIdentifier.isDbFileIdentifier()) {
                    await this.copyDbFileToBuffer(height, buffer, bufferOffset, obj.offset, obj.size);
                } else {
                    await storage.copyFileToBuffer(
                        obj.fileIdentifier,
                        buffer,
                        bufferOffset,
                        obj.offset,
                        obj.size,
                    );
                }
                bufferOffset += obj.size;
            }
        );

        return buffer;
    }

    /**
     * Loads a snapshot chunk received from another node.
     * Called from ApplySnapshotChunk.
     */
    async loadReceivedChunk(storage: Storage, index: number, buffer: Uint8Array, isLast: boolean) {
        this.logger.info(`loadReceivedChunk() with index = ${index}`);

        await this.createPath();

        const chunksFilePath = path.join(this.path, IMPORTED_CHUNKS_FILENAME);

        // the very first chunk contains the chunks description file
        if (index == 0) {
            this.logger.info(`first chunk: saving chunks description file ${chunksFilePath}`);
            fs.writeFileSync(chunksFilePath, buffer);
            return;
        }

        const chunksFile = new SnapshotChunksFile(chunksFilePath);
        const info = await chunksFile.getInformation();
        let bufferOffset = 0;

        await chunksFile.processChunk(
            index - 1,
            async (obj: MicroblockStorageObject) => {
                this.logger.info(`loadReceivedChunk() - processChunk callback with fileIdentifier: ${obj.fileIdentifier.getIdAsHexa()}, fileOffset: ${obj.offset}, size: ${obj.size}`);
                if (obj.fileIdentifier.isDbFileIdentifier()) {
                    await this.copyBufferToDbFile(info.height, buffer, bufferOffset, obj.offset, obj.size);
                } else {
                    await storage.copyBufferToFile(
                        obj.fileIdentifier,
                        buffer,
                        bufferOffset,
                        obj.offset,
                        obj.size,
                    );
                }
                bufferOffset += obj.size;
            }
        );

        if (isLast) {
            await this.importDbFile(info.height);
        }
    }

    /**
     * Copies from a DB file to a buffer.
     */
    async copyDbFileToBuffer(
        height: number,
        buffer: Uint8Array,
        bufferOffset: number,
        fileOffset: number,
        size: number,
    ) {
        const copyManager = new SnapshotDataCopyManager();
        const dbFilePath = path.join(this.path, this.getFilePrefix(height) + DB_SUFFIX);

        await copyManager.copyFileToBuffer(dbFilePath, buffer, bufferOffset, fileOffset, size);
    }

    /**
     * Copies from a buffer to a DB file.
     */
    async copyBufferToDbFile(
        height: number,
        buffer: Uint8Array,
        bufferOffset: number,
        fileOffset: number,
        size: number,
    ) {
        // open database in writing mode
        const copyManager = new SnapshotDataCopyManager();
        const dbFilePath = path.join(this.path, this.getFilePrefix(height) + DB_SUFFIX);
        this.logger.info(`copying to DB file ${dbFilePath}`);

        await copyManager.copyBufferToFile(dbFilePath, buffer, bufferOffset, fileOffset, size);
    }

    /**
     * Creates a new snapshot at the current height. This will generate 3 files:
     * - snapshot-[height]-db.bin
     *   -> the dump of the database
     * - snapshot-[height]-chunks.bin
     *   -> the description of the chunks; the chunks include the full dump of the database
     *      and the microblock files up to the length they have at the time of the snapshot
     * - snapshot-[height].json
     *   -> meta information about the snapshot, used to answer ListSnapshots
     */
    async create() {
        try {
            this.snapshotInProgress++;

            if (this.snapshotInProgress > 1) {
                throw new Error(`Previous snapshot is still in progress: cancelling the creation of a new one`);
            }
            const dbIterator = this.db.getDbIterator();

            await this.createPath();

            const { height, files, earliestFileDate, dbFilePath } = await this.createDbFile(dbIterator);
            const { chunks, chunksFilePath } = await this.createChunksFile(height, files);
            const dbFileSha256 = await this.getFileSha256(dbFilePath);
            const chunksFileSha256 = await this.getFileSha256(chunksFilePath);
            const hash = NodeCrypto.Hashes.sha256(Utils.binaryFrom(dbFileSha256, chunksFileSha256));

            const jsonFilePath = path.join(this.path, this.getFilePrefix(height) + JSON_SUFFIX);

            const snapshotObject: StoredSnapshot = {
                height,
                format: FORMAT,
                chunks,
                hash,
                metadata: {
                    earliestFileDate,
                    dbFile: path.basename(dbFilePath),
                    dbFileSha256: Utils.binaryToHexa(dbFileSha256),
                    chunksFile: path.basename(chunksFilePath),
                    chunksFileSha256: Utils.binaryToHexa(chunksFileSha256),
                    jsonFile: path.basename(jsonFilePath),
                },
            };

            fs.writeFileSync(jsonFilePath, JSON.stringify(snapshotObject, null, 2));
        } finally {
            this.snapshotInProgress--;
        }
    }

    /**
     * Creates the database dump file.
     */
    private async createDbFile(dbIterator: DbIterator) {
        this.logger.info("Creating DB file")
        const { bytesPerKeyLength, bytesPerValueLength } = this.getConfiguration();
        const chainInfoTableId = Utils.numberToHexa(LevelDbTable.CHAIN_INFORMATION, 2);
        const chainInfoTableChar0 = chainInfoTableId.charCodeAt(0);
        const chainInfoTableChar1 = chainInfoTableId.charCodeAt(1);

        const dataFileTableId = Utils.numberToHexa(LevelDbTable.DATA_FILE, 2);
        const dataFileTableChar0 = dataFileTableId.charCodeAt(0);
        const dataFileTableChar1 = dataFileTableId.charCodeAt(1);

        const temporaryPath = path.join(this.path, DB_DUMP_IN_PROGRESS_FILENAME);
        this.logger.debug(`Writing in temporary file ${temporaryPath}`);
        const handle = await open(temporaryPath, 'w');

        const files: FileEntry[] = [];
        let earliestFileIdentifier = new FileIdentifier(0xff000000);
        let height: number | undefined = undefined;
        let size = 0;

        for await (const [key, value] of dbIterator) {
            if (key.length >= 256 ** bytesPerKeyLength) {
                throw new Error(`key is too long: cannot store it on ${bytesPerKeyLength} bytes`)
            }
            await handle.write(new Uint8Array(Utils.intToByteArray(key.length, bytesPerKeyLength)));
            await handle.write(key);
            if (value.length >= 256 ** bytesPerValueLength) {
                throw new Error(`value is too long: cannot store it on ${bytesPerValueLength} bytes`)
            }
            await handle.write(new Uint8Array(Utils.intToByteArray(value.length, bytesPerValueLength)));
            await handle.write(value);

            size += key.length + value.length + bytesPerKeyLength + bytesPerValueLength;

            // if this is the DB_CHAIN_INFORMATION record, collect the height
            if (key[1] == chainInfoTableChar0 && key[2] == chainInfoTableChar1) {
                const serializedChainInfo = value;
                const chainInfo = NodeEncoder.decodeChainInformation(serializedChainInfo);
                height = chainInfo.height;
            }
            // if this is a DB_DATA_FILE record, collect the file identifier and size
            else if (key[1] == dataFileTableChar0 && key[2] == dataFileTableChar1) {
                const fileIdentifier = FileIdentifier.fromKey(key.slice(4, 8));
                const serializedDataFile = value;
                const dataFile = NodeEncoder.decodeDataFile(serializedDataFile);
                files.push({ fileIdentifier, size: dataFile.fileSize });
                if (fileIdentifier.getId() < earliestFileIdentifier.getId()) {
                    earliestFileIdentifier = fileIdentifier;
                }
            }
        }
        await handle.close();

        // abort if height not defined;
        if (height === undefined) {
            throw new Error('height not defined');
        }
        const dbFilePath = path.join(this.path, this.getFilePrefix(height) + DB_SUFFIX);
        this.logger.info(`Moving temporary file ${temporaryPath} -> ${dbFilePath}`)
        await rename(temporaryPath, dbFilePath);

        files.push({ fileIdentifier: FileIdentifier.dbFileIdentifier(), size });

        let earliestFileDate = "";

        if(earliestFileIdentifier.hasExpirationDay()) {
            const path = earliestFileIdentifier.getRelativePath();
            earliestFileDate = path.filename;
        }
        return { height, files, earliestFileDate, dbFilePath };
    }

    /**
     * Imports a database dump file.
     */
    private async importDbFile(height: number) {
        const { bytesPerKeyLength, bytesPerValueLength } = this.getConfiguration();
        const dbFilePath = path.join(this.path, this.getFilePrefix(height) + DB_SUFFIX);
        this.logger.info(`Importing db file ${dbFilePath}`);
        const handle = await open(dbFilePath, 'r');
        const stats = await handle.stat();
        const fileSize = stats.size;

        const keySizeBuffer = new Uint8Array(bytesPerKeyLength);
        const valueSizeBuffer = new Uint8Array(bytesPerValueLength);
        let batch = this.db.getBatch();
        let fileOffset = 0;
        let size;
        let rd;
        let batchIndex = 0;

        await this.db.clear();

        for (let batchSize = 0; ; batchSize++) {
            rd = await handle.read(keySizeBuffer, 0, bytesPerKeyLength, fileOffset);
            fileOffset += bytesPerKeyLength;

            if (!rd.bytesRead || batchSize == DB_BATCH_SIZE) {
                batchIndex++;

                const pct = fileOffset / fileSize * 100;
                this.logger.info(`DB import in progress: batch #${batchIndex} (${pct.toFixed(2)}%)`);

                await batch.write();
                batchSize = 0;

                if (rd.bytesRead) {
                    batch = this.db.getBatch();
                }
            }

            if (!rd.bytesRead) {
                break;
            }

            size = Utils.byteArrayToInt([...keySizeBuffer]);
            const keyBuffer = new Uint8Array(size);
            rd = await handle.read(keyBuffer, 0, size, fileOffset);
            fileOffset += size;

            if (rd.bytesRead < size) {
                throw new Error(`Encountered end of file while reading key from DB file`);
            }

            rd = await handle.read(valueSizeBuffer, 0, bytesPerValueLength, fileOffset);
            fileOffset += bytesPerValueLength;

            size = Utils.byteArrayToInt([...valueSizeBuffer]);
            const valueBuffer = new Uint8Array(size);
            rd = await handle.read(valueBuffer, 0, size, fileOffset);
            fileOffset += size;

            if (rd.bytesRead < size) {
                throw new Error(`Encountered end of file while reading value from DB file`);
            }
            batch.putAtRoot([[keyBuffer, valueBuffer]]);
        }
        await handle.close();
    }

    /**
     * Creates the chunks file.
     */
    private async createChunksFile(height: number, files: FileEntry[]) {
        const chunks: Uint8Array[][] = [];
        let currentChunk: Uint8Array[] = [];
        let currentChunkSize = 0;

        for (const { fileIdentifier, size: committedSize } of files) {
            this.logger.debug(`Adding to chunks file: fileIdentifier = ${fileIdentifier.getIdAsHexa()}, committedSize = ${committedSize}`);

            let remainingSize = committedSize;
            let offset = 0;

            while (currentChunkSize + remainingSize > this.chunkSize) {
                const size = this.chunkSize - currentChunkSize;
                if (size) {
                    currentChunk.push(
                        SnapshotChunksFile.encodeChunkRecord(fileIdentifier, offset, size),
                    );
                }
                chunks.push(currentChunk);
                currentChunk = [];
                currentChunkSize = 0;
                offset += size;
                remainingSize -= size;
            }
            if (remainingSize) {
                currentChunk.push(
                    SnapshotChunksFile.encodeChunkRecord(fileIdentifier, offset, remainingSize),
                );
                currentChunkSize += remainingSize;
            }
        }

        if (currentChunkSize) {
            chunks.push(currentChunk);
        }

        const chunksFilePath = path.join(this.path, this.getFilePrefix(height) + CHUNKS_SUFFIX);
        const chunksFile = new SnapshotChunksFile(chunksFilePath);
        await chunksFile.create(height, chunks);

        return { chunks: chunks.length + 1, chunksFilePath };
    }

    /**
     * Gets a the SHA256 of a given file as a Uint8Array.
     */
    private async getFileSha256(filePath: string) {
        const readStream = fs.createReadStream(filePath);
        const hash = crypto.createHash('sha256');

        await stream.pipeline(readStream, hash);

        return new Uint8Array(hash.digest());
    }

    /**
     * Gets the snapshot file prefix for a given height.
     */
    private getFilePrefix(height: number) {
        return SNAPSHOT_PREFIX + height.toString(10).padStart(9, '0');
    }

    private async getSnapshotEntriesFromDirectory() {
        await mkdir(this.path, { recursive: true });
        return await readdir(this.path, { withFileTypes: true });
    }

    /**
     * Creates the path to snapshots (if it doesn't exist yet)
     */
    async createPath() {
        try {
            await access(this.path, fs.constants.F_OK);
        } catch (error) {
            await mkdir(this.path, { recursive: true });
        }
    }
}
