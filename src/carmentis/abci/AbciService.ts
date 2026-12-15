import {
    RequestApplySnapshotChunk,
    ResponseApplySnapshotChunk,
    RequestCheckTx,
    ResponseCheckTx,
    RequestCommit,
    ResponseCommit,
    RequestEcho,
    ResponseEcho,
    ExecTxResult,
    RequestExtendVote,
    ResponseExtendVote,
    RequestFinalizeBlock,
    ResponseFinalizeBlock,
    RequestFlush,
    ResponseFlush,
    RequestInfo,
    ResponseInfo,
    RequestInitChain,
    ResponseInitChain,
    RequestListSnapshots,
    ResponseListSnapshots,
    RequestLoadSnapshotChunk,
    ResponseLoadSnapshotChunk,
    Misbehavior,
    RequestOfferSnapshot,
    ResponseOfferSnapshot,
    RequestPrepareProposal,
    ResponsePrepareProposal,
    RequestProcessProposal,
    ResponseProcessProposal,
    RequestQuery,
    ResponseQuery,
    Snapshot,
    RequestVerifyVoteExtension,
    ResponseVerifyVoteExtension,
    ResponseVerifyVoteExtension_VerifyStatus,
    ResponseProcessProposal_ProposalStatus,
    ResponseApplySnapshotChunk_Result,
    ResponseOfferSnapshot_Result,
    ValidatorUpdate,
} from '../../proto/tendermint/abci/types';

import { Injectable, OnModuleInit } from '@nestjs/common';
import { KeyManagementService } from './services/KeyManagementService';
import { CometBFTNodeConfigService } from './CometBFTNodeConfigService';
import { GenesisSnapshotStorageService } from './GenesisSnapshotStorageService';
import { GenesisInitialTransactionsBuilder } from './GenesisInitialTransactionsBuilder';
import { Storage } from './storage/Storage';
import { StorageCleaner } from './storage/StorageCleaner';
import { Performance } from './Performance';
import { ProposalSizeBudget } from './ProposalSizeBudget';

import {
    AbciQueryEncoder,
    AbciResponse,
    AbciResponseType,
    BlockchainUtils,
    CHAIN,
    EncoderFactory,
    GenesisSnapshotAbciResponse,
    Microblock,
    MicroblockConsistencyChecker,
    NetworkProvider,
    PrivateSignatureKey,
    SectionLabel,
    Utils
} from '@cmts-dev/carmentis-sdk-core';
import { LevelDb } from './database/LevelDb';
import { SnapshotsManager } from './snapshots/SnapshotsManager';
import { ABCIQueryHandler } from './ABCIQueryHandler';
import { AbciHandlerInterface } from './AbciHandlerInterface';
import { NodeConfigService } from '../config/services/NodeConfigService';
import { MicroblockCheckResult } from './types/MicroblockCheckResult';
import { GlobalState } from './state/GlobalState';
import { GlobalStateUpdaterFactory } from './state/GlobalStateUpdaterFactory';
import { GenesisRunoff } from './GenesisRunoff';
import { getLogger } from '@logtape/logtape';
import { GlobalStateUpdateCometParameters } from './types/GlobalStateUpdateCometParameters';
import { CheckTxResponseCode } from './CheckTxResponseCode';
import { ConsensusParams } from '../../proto/tendermint/types/params';
import { CometBFTUtils } from './CometBFTUtils';
import { EarlyMicroblockRejectionService } from './services/EarlyMicroblockRejectionService';

const APP_VERSION = 1;

@Injectable()
export class AbciService implements OnModuleInit, AbciHandlerInterface {
    private initialized: boolean;

    // define custom loggers depending of the case
    private snapshotLogger = getLogger(['node', 'abci', 'snapshot']);
    private abciQueryLogger = getLogger(['node', 'abci', 'query']);
    private checkTxLogger = getLogger(['node', 'abci', 'checkTx']);
    private prepareProposalLogger = getLogger(['node', 'abci', 'prepareProposal']);
    private processProposalLogger = getLogger(['node', 'abci', 'processProposal']);
    private finalizeLogger = getLogger(['node', 'abci', 'finalize']);
    private commitLogger = getLogger(['node', 'abci', 'commit']);
    private microblockCheckerLogger = getLogger(['node', 'abci', 'microblockChecker']);
    private logger = getLogger(['node', AbciService.name]);

    private perf: Performance;

    // The ABCI query handler is used to handle queries sent to the application via the abci_query method.
    private abciQueryHandler?: ABCIQueryHandler;

    private isCatchingUp: boolean;
    private storage?: Storage;
    private db?: LevelDb;

    private state?: GlobalState;
    private snapshot?: SnapshotsManager;
    private importedSnapshot?: Snapshot;
    private genesisRunoffs: GenesisRunoff;

    constructor(
        private readonly nodeConfig: NodeConfigService,
        private readonly cometConfig: CometBFTNodeConfigService,
        private readonly kms: KeyManagementService,
        private genesisSnapshotStorage: GenesisSnapshotStorageService,
        private earlyMicroblockRejectionService: EarlyMicroblockRejectionService,
    ) {
        this.initialized = false;
        this.isCatchingUp = false;
        this.perf = new Performance(this.logger, true);
        this.genesisRunoffs = GenesisRunoff.noRunoff();
    }

    private getStorage(): Storage {
        if (!this.storage) {
            throw new Error('Storage is not initialized');
        }
        return this.storage;
    }

    private getLevelDb(): LevelDb {
        if (!this.db) {
            throw new Error('LevelDb is not initialized');
        }
        return this.db;
    }

    private getSnapshot(): SnapshotsManager {
        if (!this.snapshot) {
            throw new Error('SnapshotsManager is not initialized');
        }
        return this.snapshot;
    }

    private getGlobalState(): GlobalState {
        if (!this.state) {
            throw new Error('GlobalState is not initialized');
        }
        return this.state;
    }

    async onModuleInit() {
        // this may be called twice by Nest, so we use this safeguard to prevent a double initialization
        if (this.initialized) {
            return;
        }
        this.initialized = true;

        // define the paths where are stored the database, the storage and the snapshots.
        const {
            rootStoragePath: abciStoragePath,
            dbStoragePath,
            microblocksStoragePath,
            snapshotStoragePath,
            dbSchemasFilePath,
        } = this.nodeConfig.getStoragePaths();

        // export the DB JSON schemas (not used internally but useful for the CLI)
        await LevelDb.exportSchemas(dbSchemasFilePath);

        // instantiate the genesis runoff path if specified
        if (this.nodeConfig.isGenesisRunoffFilePathSpecified()) {
            const runoffPath = this.nodeConfig.getGenesisRunoffFilePath();
            this.logger.info(`Loading genesis runoff from file ${runoffPath}`);
            this.genesisRunoffs = GenesisRunoff.loadFromFilePathOrCreateNoRunoff(runoffPath);
        } else {
            this.logger.info('No genesis runoff file specified, using no runoff');
        }

        // display the node configuration
        const maxMicroblocksPerBlock = this.nodeConfig.getMaxMicroblocksPerBlock();
        const minMicroblockGasPriceInAtomics = this.nodeConfig.getMinMicroblockGasPriceInAtomics();
        this.logger.info(`Max microblocks per block: ${maxMicroblocksPerBlock}`);
        this.logger.info(`Min microblock gas price in atomics: ${minMicroblockGasPriceInAtomics}`);

        this.logger.info(`ABCI storage at ${abciStoragePath}`);

        this.db = new LevelDb(dbStoragePath);
        this.db.initialize();
        this.storage = new Storage(this.db, microblocksStoragePath);

        // creates the snapshot system
        const snapshotPath = snapshotStoragePath;
        const snapshotChunkSize = this.nodeConfig.getSnapshotChunkSize();
        this.snapshot = new SnapshotsManager(this.db, snapshotPath, snapshotChunkSize);
        this.state = new GlobalState(this.db, this.storage);

        // bring databases created by a previous version up to date (idempotent, no-op once done)
        await this.state.migrateValidatorIndexes();

        this.abciQueryHandler = new ABCIQueryHandler(
            this.state,
            this.db,
            this.genesisSnapshotStorage,
        );
    }

    /**
     * Handle queries sent to the CometBFT's abci_query method.
     *
     * @param serializedQuery
     */
    async Query(request: RequestQuery): Promise<ResponseQuery> {
        const response = await this.forwardAbciQueryToHandler(new Uint8Array(request.data));
        return ResponseQuery.fromPartial({
            code: 2,
            log: '',
            info: '',
            index: 0,
            key: new Uint8Array(),
            value: response,
            proof_ops: undefined,
            height: 0,
            codespace: 'Carmentis',
        });
    }

    private async forwardAbciQueryToHandler(serializedQuery: Uint8Array) {
        // we reject the query if the handler is not initialized yet.
        if (this.abciQueryHandler === undefined) {
            this.abciQueryLogger.error(`ABCI query handler is not initialized yet.`);
            return AbciQueryEncoder.encodeAbciResponse({
                responseType: AbciResponseType.ERROR,
                error: 'ABCI query handler is not initialized yet.',
            });
        }

        try {
            // decoding the request
            const abciRequest = AbciQueryEncoder.decodeAbciRequest(serializedQuery);
            this.abciQueryLogger.debug(`Receiving request of type ${abciRequest.requestType}`);

            // handle the request, encode and sends back the response
            const response = await this.abciQueryHandler.handleAbciRequest(abciRequest);
            return AbciQueryEncoder.encodeAbciResponse(response);
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : 'Unknown error';
            this.abciQueryLogger.debug(
                `ABCI query execution failed due to the following error: ${errorMsg}`,
            );
            if (error instanceof Error) {
                this.abciQueryLogger.debug(error.stack ?? 'No stack provided');
            }
            const errorResponse: AbciResponse = {
                responseType: AbciResponseType.ERROR,
                error: errorMsg,
            };
            return AbciQueryEncoder.encodeAbciResponse(errorResponse);
        }
    }

    async Info(request: RequestInfo) {
        this.logger.info(`Request from cometbft to obtain info about the chain`);
        this.isCatchingUp = false;
        const db = this.getLevelDb();
        const chainInformation = await db.getChainInformation();
        const last_block_height = chainInformation?.height || 0;
        if (last_block_height === 0) {
            this.logger.info(`Aborting info request because the chain is empty.`);
            return ResponseInfo.create({
                version: '1',
                data: 'Carmentis ABCI application',
                app_version: APP_VERSION,
                last_block_height,
            });
        } else {
            const lastBlock = await db.getBlockInformation(last_block_height);
            if (lastBlock === undefined) {
                throw new Error(
                    `Unable to retrieve information about last block at height ${last_block_height}`,
                );
            }
            const appHash = lastBlock.applicationStateHashes.appHash;
            const hex = EncoderFactory.bytesToHexEncoder();
            this.logger.info(
                `Current info: last_block_height=${last_block_height}, last_block_app_hash=${hex.encode(appHash)}`,
            );

            return ResponseInfo.create({
                version: '1',
                data: 'Carmentis ABCI application',
                app_version: APP_VERSION,
                last_block_height,
                last_block_app_hash: appHash,
            });
        }
    }

    async InitChain(request: RequestInitChain) {
        this.logger.info(`InitChain`);

        // we start by cleaning database, snapshots and storage
        await this.clearDatabase();
        await this.clearStorage();
        await this.clearSnapshots();

        // depending on if the current node is a genesis node or not
        const isGenesisNode = this.isGenesisNode(request);
        if (isGenesisNode) {
            this.logger.info(`This node is the genesis node.`);
            const issuerPrivateKey = this.kms.getIssuerPrivateKey();
            const appHash = await this.initChainAsGenesis(request, issuerPrivateKey);
            return this.createInitChainResponse(appHash);
        } else {
            this.logger.info(`This node is not the genesis node.`);
            const appHash = await this.initChainAsNode(request);
            return this.createInitChainResponse(appHash);
        }
    }

    /**
     * Checks whether the current node is a genesis node or not.
     *
     * A node is considered a genesis node if it belongs to the initial validator set (assumed to contain exactly one validator).
     * @private
     */
    private isGenesisNode(request: RequestInitChain) {
        // NOTE: I have identified a difference between the public key type provided by the InitChainRequest and the one
        // inside the cometbft config. For this reason, I ignore the public key type for the moment.
        // Hence, I assume that the types of both keys are identical.
        const currentNodePublicKey = this.cometConfig.getPublicKey();
        const initialValidatorSet = request.validators;
        this.logger.debug(`Current node public key: ${currentNodePublicKey.value}`);
        for (const validator of initialValidatorSet) {
            const base64 = EncoderFactory.bytesToBase64Encoder();
            const { pub_keyType: validatorPublicKeyType, pub_key: validatorPublicKeyValue } =
                CometBFTUtils.extractNodePublicKeyKeyFromValidatorUpdate(validator);
            const b64EncodedNodePublicKey = base64.encode(validatorPublicKeyValue);
            this.logger.debug(`Validator node public key: ${b64EncodedNodePublicKey}`);
            const isPublicKeyValueMatching = b64EncodedNodePublicKey === currentNodePublicKey.value;
            const isPublicKeyTypeMatching = validatorPublicKeyType === currentNodePublicKey.type;

            const isGenesisNode = isPublicKeyValueMatching;
            if (isGenesisNode) {
                return true;
            }
        }
        return false;
    }

    private async initChainAsNode(request: RequestInitChain) {
        let currentSnapshotFormat = this.getSnapshot().getFormat();
        try {
            this.getSnapshot().setFormat(1);

            // search and import the genesis snapshot chunks from the genesis node
            const genesisSnapshot = await this.searchGenesisSnapshotChunksFromGenesisNode();
            await this.loadReceivedGenesisSnapshotChunks(genesisSnapshot);
            await this.genesisSnapshotStorage.writeGenesisSnapshotChunksToDiskFromEncodedChunks(
                genesisSnapshot,
            );

            // migrate the database
            const globalState = this.getGlobalState();
            await globalState.migrateValidatorIndexes();

            // returns the migrated application state hash
            const { appHash } = await globalState.getApplicationStateHashes();
            return appHash;
        } finally {
            this.getSnapshot().setFormat(currentSnapshotFormat);
        }
    }

    /**
     * Loads the received genesis snapshot chunks.
     *
     * The final expected result state is the database to be created with all entries.
     *
     * @param genesisSnapshotChunks
     * @private
     */
    private async loadReceivedGenesisSnapshotChunks(genesisSnapshotChunks: Uint8Array[]) {
        // we load the chunks using the SnapshotManager
        for (let chunkIndex = 0; chunkIndex < genesisSnapshotChunks.length; chunkIndex++) {
            const chunk = genesisSnapshotChunks[chunkIndex];
            const isLastChunk = chunkIndex === genesisSnapshotChunks.length - 1;
            this.logger.info(
                `processing genesis snapshot chunk ${chunkIndex + 1} of ${genesisSnapshotChunks.length} (last: ${isLastChunk ? 'yes' : 'no'})`,
            );
            await this.getSnapshot().loadReceivedChunk(
                this.getStorage(),
                chunkIndex,
                chunk,
                isLastChunk,
            );
        }
    }

    private async initChainAsGenesis(
        request: RequestInitChain,
        issuerPrivateKey: PrivateSignatureKey,
    ) {
        // initialize the database
        await this.getLevelDb().initializeTable();

        await this.storeInitialValidatorSet(request);
        this.logger.info(`Creating initial state`);

        const builder = new GenesisInitialTransactionsBuilder(
            this.nodeConfig,
            this.getGlobalState(),
            this.genesisRunoffs,
        );
        const appHash = await builder.publishInitialBlockchainState(issuerPrivateKey, request);

        // we create the genesis state snapshot and export it.
        await this.storeGenesisStateSnapshotInSnapshotsFolder();
        await this.saveGenesisSnapshotToDisk();

        return appHash;
    }

    /**
     * Creates and store the genesis state snapshot.
     *
     * @private
     */
    private async storeGenesisStateSnapshotInSnapshotsFolder() {
        this.logger.info(`Creating genesis snapshot`);
        const snapshot = this.getSnapshot();
        const currentFormatVersion = snapshot.getFormat();
        try {
            snapshot.setFormat(1);
            await snapshot.create();
        } finally {
            snapshot.setFormat(currentFormatVersion);
        }
    }

    /**
     * Returns the genesis snapshot chunks from the genesis node.
     *
     * Performs an HTTP request to the genesis node to retrieve the genesis snapshot chunks.
     *
     * @private
     */
    private async searchGenesisSnapshotChunksFromGenesisNode() {
        // we raise an exception if the url is not provided
        const genesisNodeUrl = this.nodeConfig.getGenesisSnapshotRpcEndpoint();
        if (genesisNodeUrl === undefined) {
            throw new Error(
                `The genesis snapshot RPC endpoint is not defined. Please provide it in the configuration file.`,
            );
        }
        this.logger.debug(`Looking for genesis snapshot on the genesis node: ${genesisNodeUrl}`);
        const provider = new NetworkProvider(genesisNodeUrl);
        const snapshot = await provider.getGenesisSnapshot();
        const encoder = EncoderFactory.bytesToBase64Encoder();
        const genesisSnapshotChunks = snapshot.base64EncodedChunks.map((chunk) =>
            encoder.decode(chunk),
        );
        return genesisSnapshotChunks;
    }

    private async saveGenesisSnapshotToDisk() {
        // we assume that after the genesis state, the chain contains one block (starting at one)
        const chainHeightAfterGenesis = 1;

        // the genesis state's chunks are encoded in base64
        const base64Encoder = EncoderFactory.bytesToBase64Encoder();

        // we generate and export the genesis state as a snapshot
        const snapshotList = await this.getSnapshot().getList();
        const snapshotDescription = snapshotList.find(
            (desc) => desc.height == chainHeightAfterGenesis,
        );

        if (snapshotDescription == undefined) {
            throw new Error(
                `Unable to find the genesis snapshot (height = ${chainHeightAfterGenesis})`,
            );
        }

        const numberOfChunksToExport = snapshotDescription.chunks;
        const genesisChunks: Uint8Array[] = [];
        this.logger.info(`exporting ${numberOfChunksToExport} chunks from the genesis snapshot`);
        for (
            let chunkIndexToExport = 0;
            chunkIndexToExport < numberOfChunksToExport;
            chunkIndexToExport++
        ) {
            const chunk = await this.getSnapshot().getChunk(
                this.getStorage(),
                chainHeightAfterGenesis,
                chunkIndexToExport,
            );
            genesisChunks.push(chunk);
        }

        const genesisState: GenesisSnapshotAbciResponse = {
            responseType: AbciResponseType.GENESIS_SNAPSHOT,
            base64EncodedChunks: genesisChunks.map((chunk) => base64Encoder.encode(chunk)),
        };

        await this.genesisSnapshotStorage.writeGenesisSnapshotToDisk(genesisState);
    }

    private createInitChainResponse(appHash: Uint8Array) {
        /*
        const consensusParams: ConsensusParams = ConsensusParams.fromPartial({
            validator: {
                pub_key_types: ['ed25519','mldsa65'], // ['tendermint/PubKeyEd25519']
            },
        });
        */
        /*
          consensus_params: {
              feature: {
                  vote_extensions_enable_height: 2,
                  pbts_enable_height: undefined
              },
              block: {
                  max_bytes: 16777216,
                  max_gas: -1,
              },
              evidence: {
                  max_age_duration: {
                      seconds: 172800,
                      nanos: 0
                  },
                  max_bytes: 2097152,
                  max_age_num_blocks: 100000
              },
              validator: {
                  pub_key_types: ['ed25519']
              },
              version: {
                  app: 1
              },
              abci: undefined,
              synchrony: {
                  precision: {
                      seconds: 172800,
                      nanos: 0
                  },
                  message_delay: {
                      seconds: 172800,
                      nanos: 0
                  }
              }
          },
        */
        //      const consensusParams = {};
        return ResponseInitChain.create({
//          consensus_params: consensusParams,
            validators: [],
            app_hash: appHash,
        });
    }

    private async storeInitialValidatorSet(request: RequestInitChain) {
        // there's no specific processing here anymore
    }

    /**
     * Incoming transaction
     */
    async CheckTx(request: RequestCheckTx): Promise<ResponseCheckTx> {
        const referenceTimestamp = Utils.getTimestampInSeconds();
        const perfMeasure = this.perf.start('CheckTx');
        this.checkTxLogger.info(
            `CheckTx: tx_bytes=${request.tx.length}, request_type=${request.type}`,
        );
        /*
        this.logger.info(`[ CheckTx ]  --------------------------------------------------------`);
        this.logger.debug(
            `Size of transaction: ${request.tx.length} bytes / request type: ${request.type} (${typeof request.type})`,
        );
        */

        // we first attempt to parse the microblock
        try {
            const serializedMicroblock = request.tx;
            const parsedMicroblock = Microblock.loadFromSerializedMicroblock(serializedMicroblock);
            console.log(parsedMicroblock.toString());
            const canonical = parsedMicroblock.serialize().microblockData;
            if (!Utils.binaryIsEqual(new Uint8Array(canonical), serializedMicroblock)) {
                throw new Error('non-canonical microblock encoding');
            }
            const hexMicroblockHash = parsedMicroblock.getHash().encode();

            // perform early rejection of the microblock
            const shouldBeEarlyRejected =
                this.earlyMicroblockRejectionService.shouldBeRejected(parsedMicroblock);
            if (shouldBeEarlyRejected) {
                this.checkTxLogger.info(`Microblock ${hexMicroblockHash} rejected early`);
                return {
                    code: CheckTxResponseCode.KO,
                    log: '',
                    data: new Uint8Array(),
                    gas_wanted: 0,
                    gas_used: 0,
                    info: 'Microblock rejected early',
                    events: [],
                    codespace: 'app',
                };
            }

            // if the microblock does not contain signature, reject
            if (!parsedMicroblock.isSigned()) {
                return {
                    code: CheckTxResponseCode.KO,
                    log: '',
                    data: new Uint8Array(),
                    gas_wanted: 0,
                    gas_used: 0,
                    info: `Microblock rejected due to missing signature`,
                    events: [],
                    codespace: 'app',
                };
            }

            // We reject the microblock if the gas price is below the minimum gas price accepted by the node.
            // The minimum accepted gas price is specific to each node.
            const gasPrice = parsedMicroblock.getGasPrice();
            const minAcceptedGasPrice = this.nodeConfig.getMinMicroblockGasPriceInAtomics();
            if (gasPrice.getAmountAsAtomic() < minAcceptedGasPrice) {
                this.checkTxLogger.info(
                    `Microblock ${hexMicroblockHash} rejected: gas price is below the accepted minimum (${minAcceptedGasPrice})`,
                );
                return {
                    code: CheckTxResponseCode.KO,
                    log: '',
                    data: new Uint8Array(),
                    gas_wanted: 0,
                    gas_used: 0,
                    info: `Microblock rejected due to gas price below the accepted minimum (${minAcceptedGasPrice})`,
                    events: [],
                    codespace: 'app',
                };
            }

            this.checkTxLogger.info(`Checking microblock ${hexMicroblockHash}`);

            // we create working state to check the transaction
            const workingState = new GlobalState(this.getLevelDb(), this.getStorage());
            const checkResult = await this.checkMicroblockLocalStateConsistency(
                workingState,
                parsedMicroblock,
                referenceTimestamp,
            );
            if (checkResult.checked) {
                const vb = checkResult.vb;
                this.checkTxLogger.debug(`Type: ${CHAIN.VB_NAME[vb.getType()]}`);
                for (const section of parsedMicroblock.getAllSections()) {
                    const serializedSection = BlockchainUtils.encodeSection(section);
                    const sectionLabel = SectionLabel.getSectionLabelFromSection(section);
                    const sectionLengthInBytes = serializedSection.length;
                    const message = `${(sectionLabel + ' ').padEnd(36, '.')} ${sectionLengthInBytes} byte(s)`;
                    this.logger.debug(message);
                }

                const globalStateUpdater = GlobalStateUpdaterFactory.createGlobalStateUpdater();
                const cometParameters: GlobalStateUpdateCometParameters = {
                    blockHeight: Number.MAX_SAFE_INTEGER,
                    blockTimestamp: Utils.getTimestampInSeconds(),
                    blockMisbehaviors: [],
                };
                await globalStateUpdater.updateGlobalStateOnMicroblock(
                    workingState,
                    vb,
                    parsedMicroblock,
                    cometParameters,
                    serializedMicroblock,
                );

                this.checkTxLogger.info(`Microblock ${hexMicroblockHash} accepted`);
                return {
                    code: CheckTxResponseCode.OK,
                    log: '',
                    data: new Uint8Array(),
                    gas_wanted: 0,
                    gas_used: 0,
                    info: '',
                    events: [],
                    codespace: 'app',
                };
            } else {
                this.checkTxLogger.info(
                    `Microblock ${hexMicroblockHash} rejected: not checked: ${checkResult.error}`,
                );
                return {
                    code: CheckTxResponseCode.KO,
                    log: '',
                    data: new Uint8Array(),
                    gas_wanted: 0,
                    gas_used: 0,
                    info: checkResult.error,
                    events: [],
                    codespace: 'app',
                };
            }
        } catch (e) {
            if (e instanceof Error) {
                this.checkTxLogger.warn(
                    `Microblock rejected due to an unexpected error: ${e.message} at ${e.stack}`,
                );
            } else {
                this.checkTxLogger.warn('Microblock rejected due to an error');
            }

            return {
                code: CheckTxResponseCode.KO,
                log: '',
                data: new Uint8Array(),
                gas_wanted: 0,
                gas_used: 0,
                info: e instanceof Error ? e.message : typeof e === 'string' ? e : 'CheckTx error',
                events: [],
                codespace: 'app',
            };
        } finally {
            perfMeasure.end();
        }
    }

    /**
     * Extract the relevant Comet parameters from a Comet request: block height, block timestamp and misbehaviors
     * This supports PrepareProposalRequest, ProcessProposalRequest and FinalizeBlockRequest
     */
    extractCometParameters(
        request: RequestPrepareProposal | RequestProcessProposal | RequestFinalizeBlock,
    ): GlobalStateUpdateCometParameters {
        const defaultTimestamp = 0;
        const timeInRequest = CometBFTUtils.convertDateInTimestamp(request.time); //request.time?.seconds;
        if (timeInRequest === undefined) {
            this.logger.warn(
                `No block timestamp provided in request: using timestamp ${defaultTimestamp}`,
            );
        }
        const blockHeight = Number(request.height);
        const blockTimestamp = CometBFTUtils.convertDateInTimestamp(request.time); //Number(request.time?.seconds ?? defaultTimestamp);
        const blockMisbehaviors: Misbehavior[] = request.misbehavior;

        return { blockHeight, blockTimestamp, blockMisbehaviors };
    }

    /**
     * Prepares a proposal by validating transactions against specific criteria
     * and returns a prepared proposal response containing only valid transactions.
     *
     * @param {PrepareProposalRequest} request - The proposal request containing
     * transaction data, block height, and timestamp.
     * @param {Array<string>} request.txs - An array of transactions to be validated.
     * @param {number} request.height - The height of the current block.
     * @param {Object} [request.time] - The block timestamp object.
     * @param {number} [request.time.seconds] - The seconds part of the block timestamp.
     *
     * @return {Promise<PrepareProposalResponse>} A promise resolving to the proposal response
     * object containing the filtered list of valid transactions.
     */
    async PrepareProposal(request: RequestPrepareProposal) {
        const cometParameters = this.extractCometParameters(request);
        const height = cometParameters.blockHeight;
        const nbTxs = request.txs.length;
        const ts = cometParameters.blockTimestamp;
        const maxTxBytes = request.max_tx_bytes;

        this.prepareProposalLogger.info(
            `PrepareProposal: height=${height}, nb_txs=${nbTxs}, ts=${ts}, request.max_tx_bytes=${maxTxBytes}`,
        );
        /*
        this.logger.info(
            `[ PrepareProposal - Height: ${cometParameters.blockHeight} ]  --------------------------------------------------------`,
        );
        this.logger.info(
            `Handling ${request.txs.length} transactions at ts ${cometParameters.blockTimestamp}`,
        );
         */

        // Step 1: transaction decoding (and early rejection)
        const workingState = new GlobalState(this.getLevelDb(), this.getStorage());
        const txs = request.txs;
        const microblocks: { tx: Uint8Array; feesInAtomics: number }[] = [];
        for (const tx of txs) {
            try {
                // decoding
                const parsedMicroblock = Microblock.loadFromSerializedMicroblock(tx);

                // early rejection
                const shouldBeEarlyRejected =
                    this.earlyMicroblockRejectionService.shouldBeRejected(parsedMicroblock);
                if (shouldBeEarlyRejected) {
                    this.prepareProposalLogger.info(
                        `Microblock ${parsedMicroblock.getHash().encode()} rejected early`,
                    );
                    continue;
                }

                // this microblock can proceed to the next steps
                const gas = parsedMicroblock.getGas();
                const gasPriceInAtomics = parsedMicroblock.getGasPrice().getAmountAsAtomic();
                const feesInAtomics = gas * gasPriceInAtomics;
                microblocks.push({
                    //mb: parsedMicroblock,
                    tx,
                    feesInAtomics,
                });
            } catch (e) {
                if (e instanceof Error) {
                    this.prepareProposalLogger.error(
                        `Microblock rejected due to the following error: ${e.message}`,
                    );
                } else {
                    this.prepareProposalLogger.error(
                        `Microblock rejected due to the following error: ${e}`,
                    );
                }
            }
        }

        // Step 2: microblock ordering based on gas in descending order
        const sortedMicroblocks = microblocks.sort((a, b) => {
            return b.feesInAtomics - a.feesInAtomics;
        });

        // Step 3: check and verify microblocks until max size is reached
        const proposedTxs: Uint8Array[] = [];

        // define the limits
        const protocolVariables = await workingState.getProtocolState();
        const maxBlockSize = protocolVariables.getMaximumBlockSizeInBytes();
        const protocolLevelMaxMicroblocksPerBlock =
            protocolVariables.getProtocolVariables().maxMicroblocksPerBlock;
        const configLeveLMaxMicroblocksPerBlock = this.nodeConfig.getMaxMicroblocksPerBlock();
        let maxMicroblocksPerBlock =
            // should be a positive, safe, strictly positive integer
            Number.isInteger(configLeveLMaxMicroblocksPerBlock) &&
            Number.isSafeInteger(configLeveLMaxMicroblocksPerBlock) &&
            0 < configLeveLMaxMicroblocksPerBlock
                ? configLeveLMaxMicroblocksPerBlock
                : protocolLevelMaxMicroblocksPerBlock;
        maxMicroblocksPerBlock = Math.min(
            maxMicroblocksPerBlock,
            protocolLevelMaxMicroblocksPerBlock,
        );
        const globalStateUpdater = GlobalStateUpdaterFactory.createGlobalStateUpdater();

        let currentBlockSizeInBytes = 0;

        // The encoded size of the response must fit both max_tx_bytes and the receive limit of the CometBFT gRPC
        // client: CometBFT panics if either is exceeded. Unlike the raw block size below, this accounts for the
        // protobuf framing of each transaction. This is a local proposer constraint, not checked in ProcessProposal.
        const responseSizeBudget = new ProposalSizeBudget(maxTxBytes);

        await globalStateUpdater.updateGlobalStateOnBlock(workingState, cometParameters);
        for (const entry of sortedMicroblocks) {
            // recover the parsed microblock
            const tx = entry.tx;
            const parsedMicroblock = Microblock.loadFromSerializedMicroblock(tx);

            // we break the proposal creation early if the maximum number of microblocks per block is reached.
            if (maxMicroblocksPerBlock <= proposedTxs.length) {
                this.prepareProposalLogger.info(
                    `Block size in microblocks limit reached. Stopping proposal creation with ${proposedTxs.length} transactions.`,
                );
                break;
            }

            // we break the proposal creation early if this transaction would make the block exceeding
            // the max block size.
            if (currentBlockSizeInBytes + tx.length > maxBlockSize) {
                this.prepareProposalLogger.info(
                    `Block size limit reached. Stopping proposal creation with ${proposedTxs.length} transactions.`,
                );
                break;
            }

            // we break the proposal creation early if this transaction would make the encoded response exceed
            // max_tx_bytes or the transport limit.
            if (!responseSizeBudget.canFit(tx.length)) {
                this.prepareProposalLogger.info(
                    `Encoded response size limit reached (${responseSizeBudget.getEncodedSizeInBytes()} / ${responseSizeBudget.getMaxEncodedSizeInBytes()} bytes). Stopping proposal creation with ${proposedTxs.length} transactions.`,
                );
                break;
            }

            try {
                // check its consistency
                // with the local state of the virtual blockchain where it is attached
                const localStateConsistentWithMicroblock =
                    await this.checkMicroblockLocalStateConsistency(
                        workingState,
                        parsedMicroblock,
                        cometParameters.blockTimestamp,
                    );

                if (localStateConsistentWithMicroblock.checked) {
                    // we now check the consistency of the working state with the global state
                    const updatedVirtualBlockchain = localStateConsistentWithMicroblock.vb;
                    await globalStateUpdater.updateGlobalStateOnMicroblock(
                        workingState,
                        updatedVirtualBlockchain,
                        parsedMicroblock,
                        cometParameters,
                        tx,
                    );

                    // the transaction is valid and respects the block, accept it in the block
                    proposedTxs.push(tx);
                    currentBlockSizeInBytes += tx.length;
                    responseSizeBudget.add(tx.length);
                } else {
                    // we rejected, the microblock goes back to the mempool
                    this.prepareProposalLogger.info(
                        `Microblock ${parsedMicroblock.getHash().encode()} rejected: ${localStateConsistentWithMicroblock.error}`,
                    );
                    this.earlyMicroblockRejectionService.markMicroblockAsRejected(parsedMicroblock);
                }
            } catch (e) {
                // TODO: reject case
                if (e instanceof Error) {
                    this.prepareProposalLogger.error(
                        `Microblock rejected due to the following error: ${e.message}`,
                    );
                    this.prepareProposalLogger.debug(`Details of the error: ${e.stack}`);
                }
                this.earlyMicroblockRejectionService.markMicroblockAsRejected(parsedMicroblock);
            }
        }

        this.prepareProposalLogger.debug(
            `Included ${proposedTxs.length} transaction(s) out of ${txs.length}`,
        );

        return ResponsePrepareProposal.create({
            txs: proposedTxs,
        });
    }

    /**
     * Executed by all validators answer:
     *      PROPOSAL_UNKNOWN = 0; // Unknown status. Returning this from the application is always an error.
     *      PROPOSAL_ACCEPT  = 1; // Status that signals that the application finds the proposal valid.
     *      PROPOSAL_REJECT  = 2; // Status that signals that the application finds the proposal invalid.
     *
     * @param request
     * @constructor
     */
    async ProcessProposal(request: RequestProcessProposal) {
        const perfMeasure = this.perf.start('ProcessProposal');
        const cometParameters = this.extractCometParameters(request);
        const height = cometParameters.blockHeight;
        const nbTxs = request.txs.length;
        const ts = cometParameters.blockTimestamp;

        this.processProposalLogger.info(
            `ProcessProposal: height=${height}, nb_txs=${nbTxs}, ts=${ts}`,
        );

        /*
        this.logger.info(
            `[ ProcessProposal - Height: ${cometParameters.blockHeight} ]  --------------------------------------------------------`,
        );
        this.logger.info(
            `Handling ${request.txs.length} transactions at ts ${cometParameters.blockTimestamp}`,
        );

         */

        const workingState = new GlobalState(this.getLevelDb(), this.getStorage());

        // reject the proposal if proposed block exceeds the protocol-level limits...
        const protocolVariables = await workingState.getProtocolState();

        // ... in number of microblocks per block
        const protocolLevelMaxMicroblocksPerBlock =
            protocolVariables.getProtocolVariables().maxMicroblocksPerBlock;
        const mbsInBlock = request.txs.length;
        if (protocolLevelMaxMicroblocksPerBlock < mbsInBlock) {
            this.processProposalLogger.error(
                `Microblocks per block exceeds protocol-level limits: ${mbsInBlock} > ${protocolLevelMaxMicroblocksPerBlock}`,
            );
            return ResponseProcessProposal.create({
                status: ResponseProcessProposal_ProposalStatus.REJECT,
            });
        }

        // ... in total bytes size (only the transactions, the resulting block may
        // exceed the protocol-level limits in size when including the header)
        const maxBlockSizeInBytes = protocolVariables.getMaximumBlockSizeInBytes();
        const blockSizeInBytes = request.txs.reduce((acc, tx) => acc + tx.length, 0);
        if (maxBlockSizeInBytes < blockSizeInBytes) {
            this.processProposalLogger.error(
                `Block size exceeds protocol-level limits: ${blockSizeInBytes} bytes > ${maxBlockSizeInBytes} bytes`,
            );
            return ResponseProcessProposal.create({
                status: ResponseProcessProposal_ProposalStatus.REJECT,
            });
        }

        // proceed to the global state update
        const globalStateUpdater = GlobalStateUpdaterFactory.createGlobalStateUpdater();
        let status = ResponseProcessProposal_ProposalStatus.ACCEPT;
        await globalStateUpdater.updateGlobalStateOnBlock(workingState, cometParameters);
        for (const tx of request.txs) {
            try {
                // we attempt to parse the received microblock and check its consistency
                // with the local state of the virtual blockchain where it is attached
                const parsedMicroblock = Microblock.loadFromSerializedMicroblock(tx);
                const localStateConsistentWithMicroblock =
                    await this.checkMicroblockLocalStateConsistency(
                        workingState,
                        parsedMicroblock,
                        cometParameters.blockTimestamp,
                    );

                // we now check the consistency of the working state with the global state
                if (localStateConsistentWithMicroblock.checked) {
                    const updatedVirtualBlockchain = localStateConsistentWithMicroblock.vb;
                    await globalStateUpdater.updateGlobalStateOnMicroblock(
                        workingState,
                        updatedVirtualBlockchain,
                        parsedMicroblock,
                        cometParameters,
                        tx,
                    );
                } else {
                    status = ResponseProcessProposal_ProposalStatus.REJECT;
                    this.processProposalLogger.error(
                        `Microblock  ${parsedMicroblock.getHash().encode()} rejected: ${localStateConsistentWithMicroblock.error}`,
                    );
                    break;
                }
            } catch (e) {
                status = ResponseProcessProposal_ProposalStatus.REJECT;
                this.processProposalLogger.error(
                    `Microblock rejected due to the following raised error: ${e}`,
                );
                break;
            }
        }

        perfMeasure.end();

        return ResponseProcessProposal.create({ status });
    }

    ExtendVote(request: RequestExtendVote) {
        return ResponseExtendVote.create({});
    }

    VerifyVoteExtension(request: RequestVerifyVoteExtension) {
        return Promise.resolve(
            ResponseVerifyVoteExtension.create({
                status: ResponseVerifyVoteExtension_VerifyStatus.ACCEPT,
            }),
        );
    }

    async FinalizeBlock(request: RequestFinalizeBlock) {
        const perfMeasure = this.perf.start('FinalizeBlock');
        const cometParameters = this.extractCometParameters(request);
        const height = cometParameters.blockHeight;
        const nbTxs = request.txs.length;
        const ts = cometParameters.blockTimestamp;

        this.finalizeLogger.info(`FinalizeBlock: height=${height}, nb_txs=${nbTxs}, ts=${ts}`);
        /*
        this.logger.info(
            `[ FinalizeBlock - Height: ${cometParameters.blockHeight} ]  --------------------------------------------------------`,
        );
        this.logger.info(
            `Handling ${request.txs.length} transactions at ts ${cometParameters.blockTimestamp}`,
        );

         */

        const workingState = this.getGlobalState();
        workingState.clearCaches();
        const txResults: ExecTxResult[] = [];
        const globalStateUpdater = GlobalStateUpdaterFactory.createGlobalStateUpdater();

        await globalStateUpdater.updateGlobalStateOnBlock(workingState, cometParameters);

        for (const tx of request.txs) {
            // set a non-zero (invalid) tx_result code by default, then set it to 0 if everything is OK
            let code = 1;
            try {
                // we attempt to parse the received microblock and check its consistency
                // with the local state of the virtual blockchain where it is attached
                const parsedMicroblock = Microblock.loadFromSerializedMicroblock(tx);
                const localStateConsistentWithMicroblock =
                    await this.checkMicroblockLocalStateConsistency(
                        workingState,
                        parsedMicroblock,
                        cometParameters.blockTimestamp,
                    );

                if (localStateConsistentWithMicroblock.checked) {
                    // we now check the consistency of the working state with the global state
                    const updatedVirtualBlockchain = localStateConsistentWithMicroblock.vb;
                    await globalStateUpdater.updateGlobalStateOnMicroblock(
                        workingState,
                        updatedVirtualBlockchain,
                        parsedMicroblock,
                        cometParameters,
                        tx,
                    );
                    code = 0;
                    perfMeasure.event('fees');
                } else {
                    this.finalizeLogger.fatal(
                        `Microblock ${parsedMicroblock.getHash().encode()} has been rejected during FinalizeBlock`,
                    );
                }
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : 'Unknown error';
                this.finalizeLogger.fatal(
                    `A transaction has been rejected during FinalizeBlock: ${errorMessage}`,
                );
            } finally {
                txResults.push(
                    ExecTxResult.create({
                        code,
                        data: new Uint8Array(),
                        log: '',
                        info: '',
                        gas_wanted: 0,
                        gas_used: 0,
                        events: [],
                        codespace: 'app',
                    }),
                );
            }
        }

        const appHash = await globalStateUpdater.finalizeBlockApproval(workingState, request);

        perfMeasure.end();

        // obtain the validator set update and map it to the CometBFT' internal type
        const validatorSetUpdates = globalStateUpdater.getCometValidatorSetUpdates();
        const validatorUpdate: ValidatorUpdate[] = validatorSetUpdates.map((update) => {
            let pub_key;
            switch (update.pub_key_type) {
                case 'ed25519': {
                    pub_key = { ed25519: update.pub_key_bytes };
                    break;
                }
                case 'mldsa65': {
                    pub_key = { mldsa65: update.pub_key_bytes };
                    break;
                }
                default: {
                    throw new Error(`unsupported key type '${update.pub_key_type}'`);
                }
            }
            const obj = {
                power: update.power,
                pub_key,
            };
            return obj;
        });

        const consensusParamsUpdate = globalStateUpdater.getCometConsensusParamsUpdate();

        const finalizeBlockResponse: ResponseFinalizeBlock = {
            tx_results: txResults,
            app_hash: appHash,
            events: [],
            validator_updates: validatorUpdate,
            consensus_param_updates: consensusParamsUpdate !== null ? consensusParamsUpdate : undefined,
        };

        return ResponseFinalizeBlock.create(finalizeBlockResponse);
    }

    async Commit(request: RequestCommit) {
        const state = this.getGlobalState();
        const commitHeight = (await state.getCachedDatabase().getChainInformation()).height;
        this.commitLogger.info(`Commit height=${commitHeight}`);

        const db = this.getLevelDb();
        const snapshot = this.getSnapshot();

        if (!state.hasSomethingToCommit()) {
            this.commitLogger.warn(`nothing to commit`);
            return ResponseCommit.create({});
        }

        await state.commit();
        this.commitLogger.debug(`Commit done`);

        // if this is the first block of the day, delete expired data files
        const newDayTimestamp = state.getNewDayTimestamp();
        if (newDayTimestamp !== 0) {
            this.commitLogger.info(`Starting storage cleaner`);
            const storage = this.getStorage();
            const storageCleaner = new StorageCleaner(snapshot, storage);
            try {
                const res = await storageCleaner.removeExpiredDataFiles(newDayTimestamp);
                if (res !== null) {
                    state.setNewDayTimestamp(0);
                }
            } catch (err) {
                this.logger.error(`removeExpiredDataFiles() failed: ${String(err)}`);
            }
        }

        // Create snapshots under conditions that we are not already importing snapshots and it is
        // the right period to generate snapshots.
        let retainedHeight = 0;
        const isNotImportingSnapshot = !this.isCatchingUp;
        const snapshotBlockPeriod = this.nodeConfig.getSnapshotBlockPeriod();
        const chainInfoObject = await db.getChainInformation();
        const isTimeToGenerateSnapshot = chainInfoObject.height % snapshotBlockPeriod == 0;

        if (isNotImportingSnapshot && isTimeToGenerateSnapshot) {
            this.commitLogger.info(`Creating snapshot at height ${chainInfoObject.height}`);
            const maxSnapshots = this.nodeConfig.getMaxSnapshots();
            await snapshot.clear(maxSnapshots - 1);

            snapshot
                .create()
                .catch((error) => {
                    this.commitLogger.error(
                        `Snapshot creation at height ${chainInfoObject.height} failed with the following error:`,
                    );
                    this.commitLogger.error(String(error));
                })
                .then(() =>
                    this.commitLogger.info(
                        `Done creating snapshot at height ${chainInfoObject.height}`,
                    ),
                );

            // We preserve a certain amount of blocks that are not put in a snapshot.
            const blockHistoryBeforeSnapshot = this.nodeConfig.getBlockHistoryBeforeSnapshot();
            if (blockHistoryBeforeSnapshot) {
                retainedHeight = Math.max(0, chainInfoObject.height - blockHistoryBeforeSnapshot);
            }
        }

        return ResponseCommit.create({
            retain_height: retainedHeight,
        });
    }

    async ListSnapshots(request: RequestListSnapshots) {
        this.snapshotLogger.info(`Listing snapshot`);

        const list = await this.getSnapshot().getList();

        this.snapshotLogger.debug(`snapshot.getList(): ${list.length}`);
        list.forEach((object) =>
            this.snapshotLogger.debug(
                JSON.stringify({
                    height: object.height,
                    format: object.format,
                    chunks: object.chunks,
                    hash: Utils.binaryFromHexa(object.hash),
                }),
            ),
        );

        const snapshots: Snapshot[] = list.map((object) => {
            // FIXME: use serialized version of object.metadata?
            const metadata = new Uint8Array();

            return {
                height: object.height,
                format: object.format,
                chunks: object.chunks,
                hash: Utils.binaryFromHexa(object.hash),
                metadata,
            };
        });

        return ResponseListSnapshots.create({
            snapshots,
        });
    }

    async LoadSnapshotChunk(request: RequestLoadSnapshotChunk) {
        this.snapshotLogger.info(
            `EVENT: loadSnapshotChunk height=${request.height} (typeof height: ${typeof request.height})`,
        );

        const height: number = Number(request.height); // TODO: ensure conversion
        const chunk = await this.getSnapshot().getChunk(this.getStorage(), height, request.chunk);

        return ResponseLoadSnapshotChunk.create({
            chunk,
        });
    }

    async OfferSnapshot(request: RequestOfferSnapshot) {
        this.snapshotLogger.info(`EVENT: offerSnapshot`);
        const snapshot = request.snapshot;

        if (snapshot === undefined) {
            this.logger.error('received an undefined snapshot');
            return ResponseOfferSnapshot.create({
                result: ResponseOfferSnapshot_Result.REJECT,
            });
        }

        const accepted = this.getSnapshot().isSnapshotFormatAccepted(snapshot.format);

        if (!accepted) {
            return ResponseOfferSnapshot.create({
                result: ResponseOfferSnapshot_Result.REJECT_FORMAT,
            });
        }

        this.importedSnapshot = snapshot;

        return ResponseOfferSnapshot.create({
            result: ResponseOfferSnapshot_Result.ACCEPT,
        });
    }

    async ApplySnapshotChunk(request: RequestApplySnapshotChunk) {
        this.snapshotLogger.info(`EVENT: applySnapshotChunk index=${request.index}`);

        // reject if the provided snapshot is not defined
        if (this.importedSnapshot === undefined) {
            this.snapshotLogger.error(`Cannot apply snapshot chunk: imported snapshot undefined`);
            return ResponseApplySnapshotChunk.create({
                result: ResponseApplySnapshotChunk_Result.ABORT,
                //result: ResponseApplySnapshotChunkResult.APPLY_SNAPSHOT_CHUNK_RESULT_ABORT,
            });
        }

        const isLast = request.index == this.importedSnapshot.chunks - 1;
        await this.getSnapshot().loadReceivedChunk(
            this.getStorage(),
            request.index,
            request.chunk,
            isLast,
        );
        if (isLast) {
            // the restored database may come from a node running a previous version
            await this.getGlobalState().migrateValidatorIndexes();
        }
        const result = ResponseApplySnapshotChunk_Result.ACCEPT;
        //const result = ResponseApplySnapshotChunkResult.APPLY_SNAPSHOT_CHUNK_RESULT_ACCEPT;

        return ResponseApplySnapshotChunk.create({
            result,
            refetch_chunks: [],
            reject_senders: [],
        });
    }

    private async clearDatabase() {
        this.logger.info(`Clearing database`);
        await this.getLevelDb().clear();
    }

    private async clearStorage() {
        this.logger.info(`Clearing storage`);
        await this.getStorage().clear();
    }

    private async clearSnapshots() {
        this.logger.info(`Clearing snapshots`);
        await this.getSnapshot().clear(0);
    }

    Echo(request: RequestEcho): Promise<ResponseEcho> {
        return Promise.resolve({
            message: `Echo: ${request.message}`,
        });
    }

    Flush(request: RequestFlush): Promise<ResponseFlush> {
        return Promise.resolve({});
    }

    /**
     * Checks that the genesis seed is unique for a genesis microblock.
     */
    private async checkGenesisSeedUniquenessOrFail(
        workingState: GlobalState,
        checkedMicroblock: Microblock,
    ) {
        if (checkedMicroblock.getHeight() === 1) {
            const seed = checkedMicroblock.getPreviousHash().toBytes().slice(8);
            const seedExists = await workingState.genesisSeedExists(seed);
            if (seedExists) {
                throw new Error(
                    `The genesis seed declared in the microblock has already been used`,
                );
            }
        }
    }

    /**
     * Checks a microblock and invokes the section callbacks of the node.
     */
    private async checkMicroblockLocalStateConsistency(
        workingState: GlobalState,
        checkedMicroblock: Microblock,
        referenceTimestamp = Utils.getTimestampInSeconds(),
    ): Promise<MicroblockCheckResult> {
        this.microblockCheckerLogger.debug(`Checking microblock local state consistency`);
        const microblockCheckTimer = this.perf.start('checking microblock');
        try {
            await this.checkGenesisSeedUniquenessOrFail(workingState, checkedMicroblock);

            const checker = new MicroblockConsistencyChecker(workingState, checkedMicroblock);

            // loading and checking virtual blockchain consistency when adding the microblock
            this.microblockCheckerLogger.debug(`Checking virtual blockchain consistency...`);
            await checker.checkVirtualBlockchainConsistencyOrFail();

            // check the consistency of the timestamp defined in the microblock
            this.microblockCheckerLogger.debug('Checking timestamp consistency...');
            checker.checkTimestampOrFail(referenceTimestamp);

            // checking gas consistency
            this.microblockCheckerLogger.debug('Checking gas consistency...');
            await checker.checkGasOrFail(referenceTimestamp);

            const vb = checker.getVirtualBlockchain();
            return { checked: true, vb: vb };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            this.microblockCheckerLogger.error(`Microblock rejected: ${errorMessage}`);
            if (error instanceof Error) {
                this.microblockCheckerLogger.debug(`Error details: ${error}`);
                this.microblockCheckerLogger.debug(error.stack || 'No stack trace available');
            }
            return {
                checked: false,
                error: errorMessage,
            };
        } finally {
            microblockCheckTimer.end();
        }
    }
}