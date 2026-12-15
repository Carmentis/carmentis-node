// Simulated CometBFT driving the real AbciService through the ABCI calls it receives in production
// (InitChain, PrepareProposal, ProcessProposal, FinalizeBlock, Commit, Query, ...), with a controlled clock.
// NB: ./testState must be imported first (it loads LevelDb before CachedLevelDb, avoiding a circular import).
import { TestNode, TestAccount } from './testState';
import { cp, mkdtemp, readdir, rm, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { expect, vi } from 'vitest';
import {
    AbciQueryEncoder,
    AbciRequest,
    AbciResponse,
    CMTSToken,
    EncoderFactory,
    Hash,
    Microblock,
    Provider,
    Secp256k1PrivateSignatureKey,
    SectionType,
    Utils,
    VirtualBlockchainType,
} from '@cmts-dev/carmentis-sdk-core';
import { AbciService } from '../../../abci/AbciService';
import { NodeConfigService } from '../../../config/services/NodeConfigService';
import { NodeConfig } from '../../../config/types/NodeConfig';
import { CometBFTNodeConfigService, Genesis, TendermintPublicKey } from '../../../abci/CometBFTNodeConfigService';
import { KeyManagementService } from '../../../abci/services/KeyManagementService';
import { GenesisSnapshotStorageService } from '../../../abci/GenesisSnapshotStorageService';
import { EarlyMicroblockRejectionService } from '../../../abci/services/EarlyMicroblockRejectionService';
import { GlobalState } from '../../../abci/state/GlobalState';
import { GlobalStateUpdater } from '../../../abci/state/GlobalStateUpdater';
import { LevelDb } from '../../../abci/database/LevelDb';
import { Storage } from '../../../abci/storage/Storage';
import { FileIdentifier } from '../../../abci/storage/FileIdentifier';
import { SnapshotsManager } from '../../../abci/snapshots/SnapshotsManager';
import { LevelDbTable } from '../../../abci/database/LevelDbTable';
import { NodeEncoder } from '../../../abci/NodeEncoder';
import { ResponseProcessProposal_ProposalStatus } from '../../../../proto/tendermint/abci/types';

export const DAY = 86400;

/** midnight (UTC) of the day containing `ts`, shifted by `days` days */
export const dayOf = (ts: number, days = 0) => Utils.addDaysToTimestamp(ts, days);

/** 'YYYYMMDD' (UTC) of a timestamp */
export function utcDayString(ts: number) {
    return new Date(ts * 1000).toISOString().slice(0, 10).replaceAll('-', '');
}

const GENESIS_NODE_PUBKEY = new Uint8Array(Array(32).keys());
const GENESIS_RUNOFF_PATH = resolve(__dirname, '../../../../../genesisRunoffs.json');

export interface SimulatedNodeOptions {
    /** a snapshot is created at each height multiple of this value (default: never) */
    snapshotBlockPeriod?: number;
    maxSnapshots?: number;
    /** reuse an existing storage directory (restart) */
    dir?: string;
    issuerSk?: Secp256k1PrivateSignatureKey;
}

export interface BlockResult {
    height: number;
    timestamp: number;
    proposedTxs: Uint8Array[];
    processStatus: ResponseProcessProposal_ProposalStatus;
    codes: number[];
    appHash: Uint8Array;
}

type Sections = Parameters<Microblock['addSections']>[0];

export class SimulatedCometNode {
    abci!: AbciService;
    height = 1;
    lastTimestamp = 0;
    issuer!: TestAccount;

    private constructor(
        readonly dir: string,
        readonly nodeConfig: NodeConfigService,
        readonly issuerSk: Secp256k1PrivateSignatureKey,
    ) {}

    /** creates and initializes a new AbciService instance on this.dir (as when the node process starts) */
    private async start() {
        const b64 = EncoderFactory.bytesToBase64Encoder();
        const pk: TendermintPublicKey = { type: '', value: b64.encode(GENESIS_NODE_PUBKEY) };
        const genesis: Genesis = {
            app_hash: '', chain_id: '', genesis_time: '', initial_height: '',
            validators: [{ address: '', pub_key: pk, power: '10', name: 'genesis' }],
        };
        const nodeConfig = this.nodeConfig;
        const cometConfig = CometBFTNodeConfigService.createFromGenesisAndTandermintPublicKey(nodeConfig, genesis, pk);
        const kms = { getIssuerPrivateKey: () => this.issuerSk } as unknown as KeyManagementService;
        this.abci = new AbciService(
            nodeConfig,
            cometConfig,
            kms,
            new GenesisSnapshotStorageService(nodeConfig),
            new EarlyMicroblockRejectionService(),
        );
        await this.abci.onModuleInit();
    }

    static async create(opts: SimulatedNodeOptions = {}) {
        const dir = opts.dir ?? await mkdtemp(join(tmpdir(), 'purge-test-'));
        const config: NodeConfig = {
            abci: { grpc: { port: 0 }, min_microblock_gas_price_in_atomics: 1, max_microblocks_per_block: 50 },
            cometbft: { exposed_rpc_endpoint: 'http://localhost:26657' },
            paths: {
                cometbft_home: dir,
                storage: dir,
                storage_relative_snapshots_folder: 'snapshots',
                storage_relative_db_folder: 'db',
                storage_relative_microblocks_folder: 'microblocks',
                storage_relative_genesis_snapshot_file: 'genesis_snapshot.json',
                storage_relative_db_schemas_file: 'db_schemas.json',
            },
            // the runoff of the repository: issuer, foundation organization, protocol and genesis validator node
            genesis: { runoffFilePath: GENESIS_RUNOFF_PATH, private_key: { sk: 'unused (see KMS stub)' } },
            snapshots: {
                snapshot_block_period: opts.snapshotBlockPeriod ?? 1_000_000_000,
                block_history_before_snapshot: 0,
                max_snapshots: opts.maxSnapshots ?? 10,
                max_snapshot_chunk_size: 2 * 1024 * 1024,
            },
        } as NodeConfig;
        const node = new SimulatedCometNode(
            dir,
            NodeConfigService.createFromConfig(config),
            opts.issuerSk ?? Secp256k1PrivateSignatureKey.gen(),
        );
        await node.start();
        return node;
    }

    // ---- internals of the AbciService -------------------------------------------------------------------------
    get state(): GlobalState { return (this.abci as any).state; }
    get db(): LevelDb { return (this.abci as any).db; }
    get storage(): Storage { return (this.abci as any).storage; }
    get snapshots(): SnapshotsManager { return (this.abci as any).snapshot; }
    get microblocksPath() { return this.nodeConfig.getStoragePaths().microblocksStoragePath; }

    /** adapter to reuse the helpers of ./testState */
    asTestNode(): TestNode {
        return {
            db: this.db, storage: this.storage, state: this.state,
            updater: GlobalStateUpdater.createUpdater(),
            cleanup: () => this.cleanup(),
        };
    }

    // ---- chain lifecycle ----------------------------------------------------------------------------------------
    async initChain(t0: number) {
        vi.setSystemTime(t0 * 1000);
        const response = await this.abci.InitChain({
            time: { seconds: t0, nanos: 0 },
            consensus_params: undefined,
            app_state_bytes: Utils.getNullHash(),
            chain_id: 'cmts:purge-test',
            initial_height: 1,
            validators: [{ power: 10, pub_key: { ed25519: GENESIS_NODE_PUBKEY } }],
        } as any);
        expect(response.app_hash).toBeDefined();
        this.height = 1;
        this.lastTimestamp = t0;

        const pk = await this.issuerSk.getPublicKey();
        const issuerId = await this.state.getAccountManager().loadAccountByPublicKey(pk);
        this.issuer = { id: issuerId, sk: this.issuerSk };
        return response;
    }

    /**
     * Runs a full consensus round for the next height: PrepareProposal -> ProcessProposal -> FinalizeBlock -> Commit.
     * When `forceTxs` is set, the proposer step is bypassed and these txs are given as is to ProcessProposal and
     * FinalizeBlock (as a byzantine proposer would do).
     */
    async produceBlockRaw(timestamp: number, txs: Uint8Array[] = [], forceTxs = false): Promise<BlockResult> {
        if (timestamp < this.lastTimestamp) throw new Error('time must not go backwards');
        vi.setSystemTime(timestamp * 1000);
        const height = this.height + 1;
        const time = { seconds: timestamp, nanos: 0 };
        const common = {
            height, time, misbehavior: [],
            next_validators_hash: Utils.getNullHash(),
            proposer_address: Utils.getNullHash(),
        };

        const prepared = await this.abci.PrepareProposal({
            ...common, txs, max_tx_bytes: 100 * 1024 * 1024, local_last_commit: undefined,
        } as any);
        const proposedTxs = forceTxs ? txs : prepared.txs;

        const processed = await this.abci.ProcessProposal({
            ...common, txs: proposedTxs, hash: Utils.getNullHash(), proposed_last_commit: undefined,
        } as any);

        const finalized = await this.abci.FinalizeBlock({
            ...common, txs: proposedTxs, hash: new Uint8Array(32).fill(height & 0xff), decided_last_commit: undefined,
        } as any);
        await this.abci.Commit({});

        this.height = height;
        this.lastTimestamp = timestamp;
        return {
            height, timestamp, proposedTxs,
            processStatus: processed.status,
            codes: finalized.tx_results.map((r) => r.code),
            appHash: finalized.app_hash,
        };
    }

    /** Same as produceBlockRaw, but asserts that all the txs are proposed, accepted and executed successfully. */
    async produceBlock(timestamp: number, txs: Uint8Array[] = []) {
        const result = await this.produceBlockRaw(timestamp, txs);
        expect(result.proposedTxs.length, 'all txs should be proposed').toBe(txs.length);
        expect(result.processStatus).toBe(ResponseProcessProposal_ProposalStatus.ACCEPT);
        expect(result.codes).toEqual(txs.map(() => 0));
        return result;
    }

    async query(request: AbciRequest): Promise<AbciResponse> {
        const response = await this.abci.Query({ data: AbciQueryEncoder.encodeAbciRequest(request), path: '', height: 0, prove: false });
        return AbciQueryEncoder.decodeAbciResponse(response.value);
    }

    /** Commit() fires snapshot creation without awaiting it: wait until it is done. */
    async waitForSnapshotAtHeight(height: number) {
        await vi.waitFor(async () => {
            const list = await this.snapshots.getList();
            if (!list.some((s) => s.height === height)) throw new Error(`no snapshot at height ${height} yet`);
            if ((this.snapshots as any).snapshotInProgress > 0) throw new Error('snapshot in progress');
        }, { timeout: 20_000, interval: 20 });
    }

    /** Stops the node and starts a new AbciService instance on the same directories. */
    async restart() {
        await this.waitForIdleSnapshots();
        await this.db.close();
        await this.start();
    }

    /**
     * Creates a second node starting from the exact same state as this one (as a node bootstrapped from a
     * snapshot of this node would do), possibly with another snapshot configuration.
     */
    async cloneTo(opts: Omit<SimulatedNodeOptions, 'dir' | 'issuerSk'> = {}) {
        await this.waitForIdleSnapshots();
        await this.db.close();
        const cloneDir = await mkdtemp(join(tmpdir(), 'purge-test-clone-'));
        await cp(this.dir, cloneDir, { recursive: true });
        await this.start();
        const clone = await SimulatedCometNode.create({ ...opts, dir: cloneDir, issuerSk: this.issuerSk });
        clone.height = this.height;
        clone.lastTimestamp = this.lastTimestamp;
        clone.issuer = this.issuer;
        return clone;
    }

    async waitForIdleSnapshots() {
        await vi.waitFor(() => {
            if ((this.snapshots as any).snapshotInProgress > 0) throw new Error('snapshot in progress');
        }, { timeout: 20_000, interval: 20 });
    }

    async cleanup() {
        await this.waitForIdleSnapshots();
        await this.db.close();
        await rm(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }

    // ---- microblock builders ------------------------------------------------------------------------------------
    async seal(mb: Microblock, payer: TestAccount, timestamp = this.lastTimestamp) {
        mb.setFeesPayerAccount(payer.id);
        mb.setTimestamp(timestamp);
        mb.setGasPrice(CMTSToken.createMilliToken(1));
        await mb.setGasAndSeal(this.state as unknown as Provider, payer.sk);
        return { serialized: new Uint8Array(mb.serialize().microblockData), id: mb.getHashAsBytes() };
    }

    async genesisMicroblock(create: () => Microblock, sections: Sections, payer: TestAccount, timestamp?: number) {
        const mb = create();
        mb.addSections(sections);
        return this.seal(mb, payer, timestamp);
    }

    /** builds a microblock extending the application ledger `ledgerId` */
    async ledgerMicroblock(ledgerId: Uint8Array, sections: Sections, payer: TestAccount, timestamp?: number) {
        const vb = await this.state.loadApplicationLedgerVirtualBlockchain(Hash.from(ledgerId));
        const mb = await vb.createMicroblock();
        mb.addSections(sections);
        return this.seal(mb, payer, timestamp);
    }

    async accountCreation(amountInAtomics: number, timestamp?: number) {
        const sk = Secp256k1PrivateSignatureKey.gen();
        const pk = await sk.getPublicKey();
        const { serialized, id } = await this.genesisMicroblock(() => Microblock.createGenesisAccountMicroblock(), [
            { type: SectionType.ACCOUNT_PUBLIC_KEY, publicKey: await pk.getPublicKeyAsBytes(), schemeId: pk.getSignatureSchemeId() },
            { type: SectionType.ACCOUNT_CREATION, amount: amountInAtomics, sellerAccount: this.issuer.id },
        ], this.issuer, timestamp);
        return { serialized, account: { id, sk } as TestAccount };
    }

    organizationCreation(owner: TestAccount, timestamp?: number) {
        return this.genesisMicroblock(() => Microblock.createGenesisOrganizationMicroblock(), [
            { type: SectionType.ORG_CREATION, accountId: owner.id },
            { type: SectionType.ORG_DESCRIPTION, name: 'ACME', website: 'https://acme.test', countryCode: 'FR', city: 'Paris' },
        ], owner, timestamp);
    }

    applicationCreation(owner: TestAccount, organizationId: Uint8Array, timestamp?: number) {
        return this.genesisMicroblock(() => Microblock.createGenesisApplicationMicroblock(), [
            { type: SectionType.APP_CREATION, organizationId },
            { type: SectionType.APP_DESCRIPTION, name: 'my app', logoUrl: '', homepageUrl: '', description: 'an application' },
        ], owner, timestamp);
    }

    /** an application ledger whose data expires at `expirationTs` (0 = endless storage) */
    ledgerCreation(owner: TestAccount, appId: Uint8Array, expirationTs: number, timestamp?: number) {
        return this.genesisMicroblock(
            () => Microblock.createGenesisMicroblock(VirtualBlockchainType.APP_LEDGER_VIRTUAL_BLOCKCHAIN, expirationTs),
            [
                { type: SectionType.APP_LEDGER_CREATION, applicationId: appId },
                { type: SectionType.APP_LEDGER_ACTOR_CREATION, id: 0, actorType: 0, name: 'owner' },
                { type: SectionType.APP_LEDGER_CHANNEL_CREATION, id: 0, isPrivate: false, creatorId: 0, name: 'public', channelKeyDerivationId: 0, sectionKeyDerivationId: 0, encryptionSchemeId: 0 },
            ],
            owner, timestamp,
        );
    }

    /** a data publication on the public channel of a ledger created by ledgerCreation() */
    ledgerData(ledgerId: Uint8Array, owner: TestAccount, payload: Uint8Array, timestamp?: number) {
        return this.ledgerMicroblock(ledgerId, [
            { type: SectionType.APP_LEDGER_PUBLIC_CHANNEL_DATA, channelId: 0, merkleRootHash: new Uint8Array(32), data: payload },
        ], owner, timestamp);
    }

    // ---- inspection ---------------------------------------------------------------------------------------------
    async dataFileTable() {
        const entries = NodeEncoder.decodeDataFileTable(await this.db.getFullTable(LevelDbTable.DATA_FILE));
        const map = new Map<number, { fileSize: number; microblockCount: number }>();
        for (const { dataFileKey, dataFile } of entries) {
            map.set(FileIdentifier.fromKey(dataFileKey).getId(), dataFile);
        }
        return map;
    }

    async microblockStorageTable() {
        const entries = await this.db.getFullTable(LevelDbTable.MICROBLOCK_STORAGE);
        return entries.map(([key, value]) => ({ hash: key, ...NodeEncoder.decodeMicroblockStorage(value) }));
    }

    /** names (YYYYMMDD) of the dated data files present on disk */
    async datedFilesOnDisk(): Promise<string[]> {
        const root = this.microblocksPath;
        if (!existsSync(root)) return [];
        const result: string[] = [];
        for (const year of await readdir(root)) {
            if (!/^\d{4}$/.test(year)) continue;
            for (const file of await readdir(join(root, year))) {
                const m = file.match(/^(\d{8})\.bin$/);
                if (m) result.push(m[1]);
            }
        }
        return result.sort();
    }

    async endlessFilesOnDisk(): Promise<Map<string, number>> {
        const dir = join(this.microblocksPath, 'endless');
        const result = new Map<string, number>();
        if (!existsSync(dir)) return result;
        for (const file of await readdir(dir)) {
            result.set(file, (await stat(join(dir, file))).size);
        }
        return result;
    }

    fileNameOf(fileIdentifier: number) {
        return new FileIdentifier(fileIdentifier).getFilePath(this.storage.getPath());
    }

    async readMicroblock(hash: Uint8Array) {
        this.state.clearCaches();
        return this.state.getFullSerializedMicroblock(Hash.from(hash));
    }

    /** day (YYYYMMDD) of the earliest dated file referenced by a stored snapshot, if any */
    async snapshotProtectedDays(): Promise<string[]> {
        const list = await this.snapshots.getList();
        return list.map((s) => s.metadata.earliestFileDate).filter((d) => /^\d{8}$/.test(d));
    }
}

/** 'YYYYMMDD' of a dated file identifier (encoded day) */
export function fileIdentifierToDayString(fileIdentifier: number) {
    return new FileIdentifier(fileIdentifier).getDateAsString();
}

export const isEndless = (fileIdentifier: number) => !new FileIdentifier(fileIdentifier).hasExpirationDay();

/**
 * Checks the consistency between the database (DATA_FILE, MICROBLOCK_STORAGE) and the data files on disk,
 * at the end of a committed block whose timestamp is `nowTs`.
 */
export async function assertStorageConsistency(node: SimulatedCometNode, nowTs: number) {
    const today = utcDayString(nowTs);
    const dataFiles = await node.dataFileTable();
    const microblocks = await node.microblockStorageTable();
    const onDisk = await node.datedFilesOnDisk();
    const protectedDays = await node.snapshotProtectedDays();
    const earliestProtected = protectedDays.sort()[0];

    // (1) every DATA_FILE entry refers to an existing, non-expired file whose size is the committed size
    for (const [fileIdentifier, dataFile] of dataFiles) {
        const filePath = node.fileNameOf(fileIdentifier);
        expect(existsSync(filePath), `DATA_FILE entry without file: ${filePath}`).toBe(true);
        expect((await stat(filePath)).size, `size of ${filePath}`).toBe(dataFile.fileSize);
        if (!isEndless(fileIdentifier)) {
            expect(fileIdentifierToDayString(fileIdentifier) >= today,
                `expired file ${filePath} still referenced in DATA_FILE on ${today}`).toBe(true);
        }
    }

    // (2) every dated file on disk is referenced in DATA_FILE, or expired but still protected by a snapshot
    const referencedDays = new Set([...dataFiles.keys()].filter((id) => !isEndless(id)).map(fileIdentifierToDayString));
    for (const day of onDisk) {
        if (referencedDays.has(day)) continue;
        expect(day < today, `non-expired file ${day}.bin is missing from DATA_FILE`).toBe(true);
        expect(earliestProtected !== undefined && earliestProtected <= day,
            `expired file ${day}.bin should have been deleted on ${today}`).toBe(true);
    }

    // (3) MICROBLOCK_STORAGE entries of each live file exactly cover the file, without overlap
    for (const [fileIdentifier, dataFile] of dataFiles) {
        const entries = microblocks
            .filter((m) => m.fileIdentifier === fileIdentifier)
            .sort((a, b) => a.offset - b.offset);
        expect(entries.length, `microblock count of file ${fileIdentifier}`).toBe(dataFile.microblockCount);
        let expectedOffset = 0;
        for (const entry of entries) {
            expect(entry.offset, `offset of microblock ${Utils.binaryToHexa(entry.hash)}`).toBe(expectedOffset);
            expectedOffset += entry.size;
        }
        expect(expectedOffset).toBe(dataFile.fileSize);
    }

    // (4) a live microblock is read back with its hash; a purged one is reported as absent without throwing
    for (const entry of microblocks) {
        const serialized = await node.readMicroblock(entry.hash);
        if (dataFiles.has(entry.fileIdentifier)) {
            expect(serialized, `live microblock ${Utils.binaryToHexa(entry.hash)} not readable`).not.toBeNull();
            const mb = Microblock.loadFromSerializedMicroblock(serialized!);
            expect(Utils.binaryToHexa(mb.getHashAsBytes())).toBe(Utils.binaryToHexa(entry.hash));
        } else if (!existsSync(node.fileNameOf(entry.fileIdentifier))) {
            expect(serialized).toBeNull();
        }
    }
}
