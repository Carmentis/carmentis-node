// End-to-end tests of the purge of expired data, driving the real AbciService with a simulated CometBFT.
//
// Each application ledger may declare an expiration day (encoded in its genesis seed). Its microblocks are
// stored in the data file of that day (microblocks/YYYY/YYYYMMDD.bin). On the first block of each day:
// - FinalizeBlock removes the expired entries of the DATA_FILE table (consensus: storage challenges, snapshots);
// - Commit physically deletes the expired data files, unless still referenced by a stored snapshot.
//
// NB: ./helpers/testState must be imported first (it loads LevelDb before CachedLevelDb, avoiding a circular import).
import { TestAccount } from './helpers/testState';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AbciRequestType, AbciResponseType, CMTSToken, Hash, Utils } from '@cmts-dev/carmentis-sdk-core';
import {
    SimulatedCometNode, assertStorageConsistency, dayOf, utcDayString, DAY,
} from './helpers/simulatedComet';
import { FileIdentifier } from '../../abci/storage/FileIdentifier';
import { ResponseProcessProposal_ProposalStatus } from '../../../proto/tendermint/abci/types';

const CMTS = (n: number) => CMTSToken.createCMTS(n).getAmountAsAtomic();
const T0 = Math.floor(Date.UTC(2026, 5, 1, 12, 0, 0) / 1000); // 2026-06-01 12:00 UTC
/** noon (UTC) of day J+n */
const noon = (n: number) => T0 + n * DAY;
/** expiration at the beginning (00:00 UTC) of day J+n */
const expiresOn = (n: number) => dayOf(T0, n);
const payload = (n: number) => new Uint8Array(200).fill(n);

const hex = Utils.binaryToHexa;
const ORIGINAL_TZ = process.env.TZ;

// each scenario runs dozens of full consensus rounds
vi.setConfig({ testTimeout: 60_000 });

let nodes: SimulatedCometNode[] = [];

async function newNode(opts: Parameters<typeof SimulatedCometNode.create>[0] = {}) {
    const node = await SimulatedCometNode.create(opts);
    nodes.push(node);
    return node;
}

beforeEach(() => {
    process.env.TZ = 'UTC';
    vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(async () => {
    for (const node of nodes) await node.cleanup();
    nodes = [];
    vi.useRealTimers();
    process.env.TZ = ORIGINAL_TZ;
});

interface World {
    node: SimulatedCometNode;
    owner: TestAccount;
    orgId: Uint8Array;
    appId: Uint8Array;
}

/** genesis at J0 (block 1), then a funded owner with an organization and an application (endless storage) */
async function setupWorld(node: SimulatedCometNode): Promise<World> {
    await node.initChain(T0 - 3600);
    const { serialized: accountTx, account: owner } = await node.accountCreation(CMTS(1000), T0);
    await node.produceBlock(T0, [accountTx]);
    const org = await node.organizationCreation(owner, T0 + 60);
    await node.produceBlock(T0 + 60, [org.serialized]);
    const app = await node.applicationCreation(owner, org.id, T0 + 120);
    await node.produceBlock(T0 + 120, [app.serialized]);
    return { node, owner, orgId: org.id, appId: app.id };
}

async function createLedger(w: World, expirationTs: number, ts: number) {
    const ledger = await w.node.ledgerCreation(w.owner, w.appId, expirationTs, ts);
    await w.node.produceBlock(ts, [ledger.serialized]);
    return ledger.id;
}

async function publish(w: World, ledgerId: Uint8Array, n: number, ts: number) {
    const mb = await w.node.ledgerData(ledgerId, w.owner, payload(n), ts);
    await w.node.produceBlock(ts, [mb.serialized]);
    return mb.id;
}

const expectedFileName = (expirationTs: number) => utcDayString(expirationTs);

// ---------------------------------------------------------------------------------------------------------------
describe('Purge of expired data (simulated CometBFT + AbciService)', () => {
    it('deletes the data of an expired ledger on the first block of the day following its expiration', async () => {
        const w = await setupWorld(await newNode());
        const { node } = w;
        const exp = expiresOn(2);
        const fileDay = expectedFileName(exp);

        const ledgerId = await createLedger(w, exp, T0 + 600);
        const mb1 = await publish(w, ledgerId, 1, T0 + 700);
        const mb2 = await publish(w, ledgerId, 2, noon(1));
        const ledgerMicroblocks = [ledgerId, mb1, mb2];

        // until the expiration day (included), the data is kept
        await node.produceBlock(dayOf(T0, 2) + 10);
        await node.produceBlock(noon(2));
        expect(await node.datedFilesOnDisk()).toEqual([fileDay]);
        for (const hash of ledgerMicroblocks) expect(await node.readMicroblock(hash)).not.toBeNull();
        await assertStorageConsistency(node, noon(2));

        // first block of J+3: the data file is removed from DATA_FILE and from the disk
        await node.produceBlock(dayOf(T0, 3) + 10);
        expect(await node.datedFilesOnDisk()).toEqual([]);
        const dataFiles = await node.dataFileTable();
        expect([...dataFiles.keys()].filter((id) => id < 0xff000000)).toEqual([]);
        for (const hash of ledgerMicroblocks) expect(await node.readMicroblock(hash)).toBeNull();
        await assertStorageConsistency(node, dayOf(T0, 3) + 10);

        // the node answers queries about purged data with an error, and keeps running
        const response = await node.query({
            requestType: AbciRequestType.GET_SERIALIZED_MICROBLOCK_BY_HEIGHT,
            virtualBlockchainId: ledgerId,
            height: 2,
        });
        expect(response.responseType).toBe(AbciResponseType.ERROR);
        const chainInfo = await node.query({ requestType: AbciRequestType.GET_CHAIN_INFORMATION });
        expect(chainInfo.responseType).toBe(AbciResponseType.CHAIN_INFORMATION);

        // a second block in the same day changes nothing
        const endlessBefore = await node.endlessFilesOnDisk();
        await node.produceBlock(noon(3));
        expect(await node.datedFilesOnDisk()).toEqual([]);
        expect(await node.endlessFilesOnDisk()).toEqual(endlessBefore);
        await assertStorageConsistency(node, noon(3));
    });

    it('keeps the data that has not expired yet when the daily purge runs, and keeps appending to it consistently', async () => {
        const w = await setupWorld(await newNode());
        const { node } = w;
        const exp = expiresOn(10);
        const fileId = FileIdentifier.fromExpirationDayAndHash(exp, new Uint8Array(32)).getId();

        const ledgerId = await createLedger(w, exp, T0 + 600);
        const mb1 = await publish(w, ledgerId, 1, T0 + 700);
        const sizeBeforePurge = (await node.dataFileTable()).get(fileId)?.fileSize;
        expect(sizeBeforePurge).toBeGreaterThan(0);

        // first block of J+1: the daily purge runs, the (non-expired) ledger file must be untouched
        await node.produceBlock(dayOf(T0, 1) + 10);
        expect(await node.datedFilesOnDisk()).toEqual([expectedFileName(exp)]);
        expect((await node.dataFileTable()).get(fileId)).toEqual({ fileSize: sizeBeforePurge, microblockCount: 2 });
        await assertStorageConsistency(node, dayOf(T0, 1) + 10);

        // new data appended to the same file after the purge
        const mb2 = await publish(w, ledgerId, 2, noon(1));
        const storage = await node.microblockStorageTable();
        const entryOf = (hash: Uint8Array) => storage.find((e) => hex(e.hash) === hex(hash))!;
        expect(entryOf(mb2).fileIdentifier).toBe(fileId);
        expect(entryOf(mb2).offset).toBe(sizeBeforePurge);
        expect(entryOf(mb2).offset).not.toBe(entryOf(mb1).offset);
        for (const hash of [ledgerId, mb1, mb2]) {
            const serialized = await node.readMicroblock(hash);
            expect(serialized).not.toBeNull();
        }
        expect((await node.dataFileTable()).get(fileId)?.microblockCount).toBe(3);
        await assertStorageConsistency(node, noon(1));

        // and again on the next days, until its expiration
        for (let d = 2; d <= 10; d++) {
            await node.produceBlock(dayOf(T0, d) + 10);
            expect(await node.datedFilesOnDisk(), `day J+${d}`).toEqual([expectedFileName(exp)]);
            await assertStorageConsistency(node, dayOf(T0, d) + 10);
        }
        await node.produceBlock(dayOf(T0, 11) + 10);
        expect(await node.datedFilesOnDisk()).toEqual([]);
        await assertStorageConsistency(node, dayOf(T0, 11) + 10);
    });

    it('never purges data with endless storage (accounts, organizations, applications, ledgers without expiration)', async () => {
        const w = await setupWorld(await newNode());
        const { node } = w;
        const endlessLedger = await createLedger(w, 0, T0 + 600);
        const endlessData = await publish(w, endlessLedger, 1, T0 + 700);
        const endlessMicroblocks = (await node.microblockStorageTable()).map((e) => e.hash);
        expect(endlessMicroblocks.length).toBeGreaterThan(0);

        let previousSizes = await node.endlessFilesOnDisk();
        for (let d = 1; d <= 30; d++) {
            const ts = dayOf(T0, d) + 10;
            if (d % 5 === 0) {
                const { serialized } = await node.accountCreation(CMTS(1), ts);
                await node.produceBlock(ts, [serialized]);
            } else {
                await node.produceBlock(ts);
            }
            const sizes = await node.endlessFilesOnDisk();
            for (const [file, size] of previousSizes) {
                expect(sizes.get(file), `endless file ${file} on J+${d}`).toBeGreaterThanOrEqual(size);
            }
            previousSizes = sizes;
        }
        for (const hash of [...endlessMicroblocks, endlessLedger, endlessData, w.orgId, w.appId]) {
            expect(await node.readMicroblock(hash), `endless microblock ${hex(hash)}`).not.toBeNull();
        }
        expect(await node.datedFilesOnDisk()).toEqual([]);
        await assertStorageConsistency(node, dayOf(T0, 30) + 10);
    });

    it('purges each ledger on its own day when several expiration days coexist', async () => {
        const w = await setupWorld(await newNode());
        const { node } = w;
        const expirationDays = [1, 3, 5];
        const ledgers: { day: number; ids: Uint8Array[] }[] = [];
        let ts = T0 + 600;
        for (const day of expirationDays) {
            const ledgerId = await createLedger(w, expiresOn(day), ts += 10);
            const data = await publish(w, ledgerId, day, ts += 10);
            ledgers.push({ day, ids: [ledgerId, data] });
        }
        expect(await node.datedFilesOnDisk()).toEqual(expirationDays.map((d) => expectedFileName(expiresOn(d))));

        for (let d = 1; d <= 7; d++) {
            const now = dayOf(T0, d) + 10;
            await node.produceBlock(now);
            const expected = expirationDays.filter((k) => k >= d).map((k) => expectedFileName(expiresOn(k)));
            expect(await node.datedFilesOnDisk(), `files present on J+${d}`).toEqual(expected);
            for (const ledger of ledgers) {
                for (const hash of ledger.ids) {
                    const serialized = await node.readMicroblock(hash);
                    if (ledger.day >= d) expect(serialized, `ledger J+${ledger.day} on J+${d}`).not.toBeNull();
                    else expect(serialized, `ledger J+${ledger.day} on J+${d}`).toBeNull();
                }
            }
            await assertStorageConsistency(node, now);
        }
    });

    it('rejects any new microblock on a ledger once it has expired', async () => {
        const w = await setupWorld(await newNode());
        const { node } = w;
        const ledgerId = await createLedger(w, expiresOn(1), T0 + 600);
        await publish(w, ledgerId, 1, T0 + 700);

        const now = noon(1);
        const late = await node.ledgerData(ledgerId, w.owner, payload(2), now);
        const ownerBalance = await node.state.getAccountManager().getAccountBalanceByAccountId(w.owner.id);
        const ledgerHeight = (await node.state.loadApplicationLedgerVirtualBlockchain(Hash.from(ledgerId))).getHeight();

        // an honest proposer does not include it
        const proposed = await node.produceBlockRaw(now, [late.serialized]);
        expect(proposed.proposedTxs).toEqual([]);

        // a byzantine proposer includes it: the proposal is rejected, and the tx fails if the block is decided anyway
        const forced = await node.produceBlockRaw(now + 10, [late.serialized], true);
        expect(forced.processStatus).toBe(ResponseProcessProposal_ProposalStatus.REJECT);
        expect(forced.codes).toEqual([1]);

        node.state.clearCaches();
        expect((await node.state.loadApplicationLedgerVirtualBlockchain(Hash.from(ledgerId))).getHeight()).toBe(ledgerHeight);
        expect((await node.state.getAccountManager().getAccountBalanceByAccountId(w.owner.id)).getAmountAsAtomic())
            .toBe(ownerBalance.getAmountAsAtomic());
        expect(await node.readMicroblock(late.id)).toBeNull();
        await assertStorageConsistency(node, now + 10);
    });

    it('does not delete an expired data file while a stored snapshot still references it', async () => {
        // blocks: 2 account, 3 organization, 4 application, 5 ledger, 6 data (+ snapshot), 7.. one block per call
        const node = await newNode({ snapshotBlockPeriod: 6, maxSnapshots: 1 });
        const w = await setupWorld(node);
        const exp = expiresOn(2);
        const fileDay = expectedFileName(exp);
        const ledgerId = await createLedger(w, exp, T0 + 600);
        await publish(w, ledgerId, 1, T0 + 700);
        expect(node.height).toBe(6);
        await node.waitForSnapshotAtHeight(6);
        const [snapshot] = (await node.snapshots.getList()).filter((s) => s.height === 6);
        expect(snapshot.metadata.earliestFileDate).toBe(fileDay);

        await node.produceBlock(noon(1));               // 7
        await node.produceBlock(noon(2));               // 8
        await node.produceBlock(dayOf(T0, 3) + 10);     // 9: expiration of the file, but protected by the snapshot
        expect(await node.datedFilesOnDisk()).toEqual([fileDay]);
        await assertStorageConsistency(node, dayOf(T0, 3) + 10);

        // the snapshot can still be served to a node performing a state sync
        for (let chunk = 0; chunk < snapshot.chunks; chunk++) {
            const response = await node.abci.LoadSnapshotChunk({ height: 6, format: snapshot.format, chunk });
            expect(response.chunk.length).toBeGreaterThan(0);
        }

        await node.produceBlock(noon(3));               // 10
        await node.produceBlock(noon(3) + 60);          // 11
        await node.produceBlock(noon(3) + 120);         // 12: new snapshot, the one of height 6 is dropped
        await node.waitForSnapshotAtHeight(12);
        expect((await node.snapshots.getList()).map((s) => s.height)).toEqual([12]);
        expect(await node.datedFilesOnDisk()).toEqual([fileDay]); // deletion only happens on the first block of a day

        await node.produceBlock(dayOf(T0, 4) + 10);     // 13: no snapshot references it anymore
        expect(await node.datedFilesOnDisk()).toEqual([]);
        await assertStorageConsistency(node, dayOf(T0, 4) + 10);
    });

    it('reaches the same application state on nodes with different snapshot settings, and after a restart', async () => {
        const a = await newNode({ snapshotBlockPeriod: 4, maxSnapshots: 3 });
        const w = await setupWorld(a);
        const b = await a.cloneTo();   // no snapshot on this one: the files are deleted as soon as they expire
        nodes.push(b);

        const both = async (ts: number, txs: Uint8Array[] = []) => {
            const ra = await a.produceBlock(ts, txs);
            const rb = await b.produceBlock(ts, txs);
            expect(hex(rb.appHash), `app hash at height ${ra.height}`).toBe(hex(ra.appHash));
            await a.waitForIdleSnapshots();
        };
        const ledger1 = await a.ledgerCreation(w.owner, w.appId, expiresOn(1), T0 + 600);
        const ledger2 = await a.ledgerCreation(w.owner, w.appId, expiresOn(3), T0 + 600);
        await both(T0 + 600, [ledger1.serialized, ledger2.serialized]);
        await both(T0 + 700, [(await a.ledgerData(ledger1.id, w.owner, payload(1), T0 + 700)).serialized]);
        for (let d = 1; d <= 5; d++) {
            await both(dayOf(T0, d) + 10);
            // ledger2 accepts data until its expiration (J+3 00:00 UTC)
            if (d < 3) await both(noon(d), [(await a.ledgerData(ledger2.id, w.owner, payload(d), noon(d))).serialized]);
            else await both(noon(d));
            expect([...(await b.dataFileTable()).entries()]).toEqual([...(await a.dataFileTable()).entries()]);
            await assertStorageConsistency(a, noon(d));
            await assertStorageConsistency(b, noon(d));
        }

        // restart of a node after a purge
        const info = await a.abci.Info({} as any);
        await a.restart();
        const infoAfterRestart = await a.abci.Info({} as any);
        expect(Number(infoAfterRestart.last_block_height)).toBe(a.height);
        expect(hex(infoAfterRestart.last_block_app_hash)).toBe(hex(info.last_block_app_hash));
        await assertStorageConsistency(a, noon(5));
        for (let d = 6; d <= 7; d++) {
            await both(dayOf(T0, d) + 10, [(await a.accountCreation(CMTS(1), dayOf(T0, d) + 10)).serialized]);
            await assertStorageConsistency(a, dayOf(T0, d) + 10);
        }
    });

    describe.each(['America/Los_Angeles', 'Pacific/Kiritimati'])('on a node running in the %s time zone', (tz) => {
        it('stores and purges the data of a ledger on the same days as a node running in UTC', async () => {
            process.env.TZ = tz;
            const w = await setupWorld(await newNode());
            const { node } = w;
            const exp = expiresOn(2);
            const ledgerId = await createLedger(w, exp, T0 + 600);
            await publish(w, ledgerId, 1, T0 + 700);
            expect(await node.datedFilesOnDisk()).toEqual([expectedFileName(exp)]);

            for (const d of [1, 2]) {
                await node.produceBlock(dayOf(T0, d) + 10);
                await node.produceBlock(noon(d));
                expect(await node.readMicroblock(ledgerId), `data must still be available on J+${d}`).not.toBeNull();
            }
            await node.produceBlock(dayOf(T0, 3) + 10);
            expect(await node.readMicroblock(ledgerId)).toBeNull();
            expect(await node.datedFilesOnDisk()).toEqual([]);
            await assertStorageConsistency(node, dayOf(T0, 3) + 10);
        });
    });
});
