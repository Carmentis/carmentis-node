// Unit tests of the components involved in the purge of expired data: file identifiers and paths (Storage),
// purge of the DATA_FILE table (CachedStorage) and physical deletion of the data files (StorageCleaner).
// See DataPurge.spec.ts for the end-to-end scenarios.
// NB: the helper must be imported first (it loads LevelDb before CachedLevelDb, avoiding a circular import)
import { TestNode, createTestNode, createIssuer, buildAccountCreation } from './helpers/testState';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { CMTSToken, Microblock, Utils } from '@cmts-dev/carmentis-sdk-core';
import { CachedStorage } from '../../abci/storage/CachedStorage';
import { CachedLevelDb } from '../../abci/database/CachedLevelDb';
import { FileIdentifier } from '../../abci/storage/FileIdentifier';
import { StorageCleaner } from '../../abci/storage/StorageCleaner';
import { SnapshotsManager } from '../../abci/snapshots/SnapshotsManager';

const DAY = 86400;
const utc = (y: number, m: number, d: number, h = 0) => Math.floor(Date.UTC(y, m - 1, d, h) / 1000);
const HASH = new Uint8Array(32).fill(0xab);
const ORIGINAL_TZ = process.env.TZ;

let node: TestNode;
let cachedDb: CachedLevelDb;
let cachedStorage: CachedStorage;
let root: string;

beforeEach(async () => {
    process.env.TZ = 'UTC';
    node = await createTestNode();
    cachedDb = new CachedLevelDb(node.db);
    cachedStorage = new CachedStorage(node.storage, cachedDb);
    root = node.storage.getPath();
});
afterEach(async () => {
    process.env.TZ = ORIGINAL_TZ;
    await node.cleanup();
});

const fileIdOf = (expirationTs: number, hash: Uint8Array) => FileIdentifier.fromExpirationDayAndHash(expirationTs, hash);
const relativePath = (fileIdentifier: FileIdentifier) => fileIdentifier.getFilePath(root).slice(root.length + 1);

async function someMicroblock() {
    const issuer = await createIssuer(node);
    const { serialized } = await buildAccountCreation(node, issuer, CMTSToken.createCMTS(1).getAmountAsAtomic());
    return { mb: Microblock.loadFromSerializedMicroblock(serialized), serialized };
}

function touch(relative: string, content = 'x') {
    const full = join(root, relative);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
    return full;
}

async function dataFileIdentifiers() {
    const entries = await cachedDb.getFullDataFileTable();
    return entries.map((e) => FileIdentifier.fromKey(e.dataFileKey).getId()).sort((a, b) => a - b);
}

const normalizePath = (path: string) => path.replace(/\\/g, '/');

// ---------------------------------------------------------------------------------------------------------------
describe('Storage file identifiers and paths', () => {
    it('stores the data expiring on a given day in the file of that day', () => {
        expect(normalizePath(relativePath(fileIdOf(utc(2026, 6, 3), HASH)))).toBe('2026/20260603.bin');
        expect(normalizePath(relativePath(fileIdOf(utc(2026, 12, 31, 12), HASH)))).toBe('2026/20261231.bin');
    });

    it('stores endless data in the endless directory, in a file chosen by the first byte of the hash', () => {
        const id = fileIdOf(0, HASH);
        expect(id.getId()).toBe(0xff0000ab);
        expect(id.hasExpirationDay()).toBe(false);
        expect(normalizePath(relativePath(id))).toBe('endless/ab.bin');
    });

    it.each(['America/Los_Angeles', 'Asia/Tokyo', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'])(
        'computes the same file for a given expiration timestamp whatever the time zone of the node (%s)',
        (tz) => {
            const timestamps = [utc(2026, 6, 3), utc(2026, 6, 3, 12), utc(2026, 6, 3, 23)];
            const inUtc = timestamps.map((ts) => fileIdOf(ts, HASH).getId());
            process.env.TZ = tz;
            const inTz = timestamps.map((ts) => fileIdOf(ts, HASH).getId());
            expect(inTz).toEqual(inUtc);
            expect(inTz.map((id) => normalizePath(relativePath(new FileIdentifier(id))))).toEqual(timestamps.map(() => '2026/20260603.bin'));
        },
    );
});

describe('Storage.getFilesWithExpirationDayBefore', () => {
    it('lists a file of day D as expired from day D+1 only', async () => {
        const file = touch('2026/20260603.bin');
        expect(await node.storage.getFilesWithExpirationDayBefore(utc(2026, 6, 2))).toEqual([]);
        expect(await node.storage.getFilesWithExpirationDayBefore(utc(2026, 6, 3))).toEqual([]);
        expect(await node.storage.getFilesWithExpirationDayBefore(utc(2026, 6, 4))).toEqual([file]);
    });

    it('ignores endless files, unrelated files and directories', async () => {
        touch('endless/00.bin');
        touch('endless/ff.bin');
        touch('2026/notes.txt');
        touch('2026/20260101.bin.tmp');
        touch('misc/20260101.bin');
        mkdirSync(join(root, '2026', '20260102.bin'), { recursive: true });
        const expired = touch('2025/20251231.bin');
        expect(await node.storage.getFilesWithExpirationDayBefore(utc(2030, 1, 1))).toEqual([expired]);
    });
});

describe('CachedStorage.purgeDataFileTable', () => {
    async function addFile(expirationTs: number) {
        const { mb, serialized } = await someMicroblock();
        await cachedStorage.addMicroblockToBuffer(expirationTs, mb, serialized);
        return fileIdOf(expirationTs, mb.getHashAsBytes()).getId();
    }

    it('removes the expired entries only, and keeps the non-expired and endless ones', async () => {
        const expired = await addFile(utc(2026, 6, 1));
        const today = await addFile(utc(2026, 6, 2));
        const future = await addFile(utc(2026, 6, 10));
        const endless = await addFile(0);
        await cachedStorage.flush();
        await cachedDb.commit();

        await cachedStorage.purgeDataFileTable(utc(2026, 6, 2));
        expect(await dataFileIdentifiers()).toEqual([today, future, endless].sort((a, b) => a - b));
        expect(await dataFileIdentifiers()).not.toContain(expired);
    });

    it('only modifies the database once the cached database is committed', async () => {
        const expired = await addFile(utc(2026, 6, 1));
        await cachedStorage.flush();
        await cachedDb.commit();

        await cachedStorage.purgeDataFileTable(utc(2026, 6, 5));
        expect(await node.db.getDataFileFromDataFileKey(new Uint8Array(Utils.intToByteArray(expired, 4)))).toBeDefined();
        await cachedDb.commit();
        expect(await node.db.getDataFileFromDataFileKey(new Uint8Array(Utils.intToByteArray(expired, 4)))).toBeUndefined();
    });

    it('keeps consistent offsets when new data is appended to a non-expired file after a purge', async () => {
        const expiration = utc(2026, 6, 10);
        const first = await someMicroblock();
        await cachedStorage.addMicroblockToBuffer(expiration, first.mb, first.serialized);
        await cachedStorage.flush();
        await cachedDb.commit();

        // daily purge, on a day before the expiration
        await cachedStorage.purgeDataFileTable(utc(2026, 6, 2));
        await cachedDb.commit();

        const second = await someMicroblock();
        await cachedStorage.addMicroblockToBuffer(expiration, second.mb, second.serialized);
        await cachedStorage.flush();
        await cachedDb.commit();

        const storageOf = (mb: Microblock) => node.db.getMicroblockStorage(mb.getHashAsBytes());
        expect((await storageOf(second.mb))?.offset).toBe(first.serialized.length);
        const fileKey = fileIdOf(expiration, HASH).getKey();
        expect(await node.db.getDataFileFromDataFileKey(fileKey)).toEqual({
            fileSize: first.serialized.length + second.serialized.length,
            microblockCount: 2,
        });
        const readHex = async (mb: Microblock) => Utils.binaryToHexa((await node.storage.readFullMicroblock(mb.getHashAsBytes()))!);
        expect(await readHex(first.mb)).toBe(Utils.binaryToHexa(first.serialized));
        expect(await readHex(second.mb)).toBe(Utils.binaryToHexa(second.serialized));
    });
});

describe('StorageCleaner', () => {
    function cleanerWithSnapshots(earliestFileDates: string[]) {
        const snapshots = {
            getList: async () => earliestFileDates.map((earliestFileDate, height) => ({ height, metadata: { earliestFileDate } })),
            isSnapshotInProgress: () => false,
        } as unknown as SnapshotsManager;
        return new StorageCleaner(snapshots, node.storage);
    }

    it('considers that snapshots without dated files do not protect anything', async () => {
        expect(await cleanerWithSnapshots([]).getEarliestSnapshotFileTimestamp()).toBe(Infinity);
        expect(await cleanerWithSnapshots(['', '']).getEarliestSnapshotFileTimestamp()).toBe(Infinity);
    });

    it('returns the earliest dated file referenced by the snapshots', async () => {
        expect(await cleanerWithSnapshots(['20260610', '', '20260603', '20260605']).getEarliestSnapshotFileTimestamp())
            .toBe(utc(2026, 6, 3));
    });

    it('deletes the expired files when no snapshot references them', async () => {
        const expired = touch('2026/20260601.bin');
        const today = touch('2026/20260602.bin');
        const future = touch('2026/20260610.bin');
        const endless = touch('endless/ab.bin');
        await cleanerWithSnapshots(['']).removeExpiredDataFiles(utc(2026, 6, 2));
        expect(existsSync(expired)).toBe(false);
        expect([today, future, endless].every(existsSync)).toBe(true);
    });

    it('keeps the expired files that are still referenced by a snapshot', async () => {
        const older = touch('2026/20260528.bin');
        const referenced = touch('2026/20260530.bin');
        const later = touch('2026/20260601.bin');
        await cleanerWithSnapshots(['20260530', '20260601']).removeExpiredDataFiles(utc(2026, 6, 5));
        expect(existsSync(older)).toBe(false);
        expect(existsSync(referenced)).toBe(true);
        expect(existsSync(later)).toBe(true);
    });

    it('does nothing when the storage contains no dated files', async () => {
        touch('endless/00.bin');
        await expect(cleanerWithSnapshots([]).removeExpiredDataFiles(utc(2026, 6, 5) + DAY)).resolves.toEqual(0);
    });
});
