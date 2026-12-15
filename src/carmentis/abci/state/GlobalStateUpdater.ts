import {
    AccountInformation,
    AccountVb,
    Base64,
    CHAIN,
    CMTSToken,
    ECO,
    Economics,
    Hash,
    Microblock,
    ProtocolVb,
    SectionType,
    Utils,
    ValidatorNodeCometbftPublicKeyDeclarationSection,
    ValidatorNodeVb,
    ValidatorNodeVotingPowerUpdateSection,
    ValidatorNodeSlashingCancellationSection,
    VirtualBlockchain,
    BalanceAvailability,
    VirtualBlockchainType,
    ChainReference,
    ChainReferenceType,
    EncoderFactory,
    ProtocolConsensusParams,
} from '@cmts-dev/carmentis-sdk-core';
import { CometBFTPublicKeyConverter } from '../CometBFTPublicKeyConverter';
import { getLogger } from '@logtape/logtape';
import { AccountManager, Transfer } from '../accounts/AccountManager';
import { GlobalState } from './GlobalState';
import { RequestFinalizeBlock } from '../../../proto/tendermint/abci/types';
import { GlobalStateUpdateCometParameters } from '../types/GlobalStateUpdateCometParameters';
import { ProcessedMicroblock } from '../types/ProcessBlockResult';
import { ApplicationStateHashes } from '../types/valibot/ApplicationStateHashes';
import { LevelDb } from '../database/LevelDb';
import { LevelDbTable } from '../database/LevelDbTable';
import { ValidatorSet } from '../types/valibot/db/db';
import { CometValidatorSetUpdate } from '../types/ValidatorSetUpdate';
import { FeesDispatcher } from '../accounts/FeesDispatcher';
import { CometBFTUtils } from '../CometBFTUtils';
import { ConsensusParams } from 'src/proto/tendermint/types/params';

const ABCI_TO_COMET_KEY_TYPE_MAPPING: Record<string, string> = {
    'tendermint/PubKeyEd25519': 'ed25519',
    'cometbft/PubKeyMlDsa65': 'mldsa65',
};

export class GlobalStateUpdater {
    static createUpdater() {
        return new GlobalStateUpdater();
    }

    // map of validator set updates
    private validatorSetUpdates: CometValidatorSetUpdate[] = [];

    // consensus parameters update
    private consensusParamsUpdate: ProtocolConsensusParams | null = null;

    // we use these values for statistics purpose
    private newObjectCounts = Array(CHAIN.N_VIRTUAL_BLOCKCHAINS).fill(0);
    private processedAndAcceptedMicroblocks: ProcessedMicroblock[] = [];
    private totalFees = 0;
    private blockSizeInBytes = 0;
    private blockSectionCount = 0;

    private logger = getLogger(['node', 'state', GlobalStateUpdater.name]);

    async updateGlobalStateOnBlock(
        globalState: GlobalState,
        cometParameters: GlobalStateUpdateCometParameters
    ) {
        const blockHeight = cometParameters.blockHeight;
        const database = globalState.getCachedDatabase();
        const accountManager = globalState.getAccountManager();
        const existingBlock = await database.getBlockContent(blockHeight);
        if (existingBlock !== undefined) {
            if (blockHeight == 1) {
                throw new Error(`duplicate block at height 1: make sure initial_height is set to "2" in genesis.json`);
            }
            else {
                throw new Error(`duplicate block at height ${blockHeight}`);
            }
        }
        const previousBlockInformation = await database.getBlockInformation(blockHeight - 1);
        const previousBlockDayTs = previousBlockInformation ?
            Utils.addDaysToTimestamp(previousBlockInformation.timestamp, 0) :
            0;
        const currentBlockDayTs = Utils.addDaysToTimestamp(cometParameters.blockTimestamp, 0);

        // process misbehaviors
        for(const misbehavior of cometParameters.blockMisbehaviors) {
            // retrieve node address
            if (misbehavior.validator === undefined) throw new Error(`Misbehavior of type ${misbehavior.type} detected, but no validator specified`);
            const validatorNodeAddress = misbehavior.validator.address;
            this.logger.error(`MISBEHAVIOR OF TYPE ${misbehavior.type} DETECTED FOR NODE '${Utils.binaryToHexa(validatorNodeAddress)}'`);

            // retrieve node identifier
            const dataObject = await database.getValidatorSet(validatorNodeAddress);
            if (dataObject === undefined) throw new Error(`Validator node with address ${Utils.binaryToHexa(validatorNodeAddress)} not found`);
            const validatorNodeHash = dataObject.validatorNodeHash;
            this.logger.debug(`Node ID is ${Utils.binaryToHexa(validatorNodeHash)}`);

            // retrieve account identifier
            const validatorNode = await globalState.loadValidatorNodeVirtualBlockchain(new Hash(validatorNodeHash));
            const accountId = await this.getAccountIdFromValidatorNode(validatorNode);
            this.logger.debug(`Account ID is ${Utils.binaryToHexa(accountId.toBytes())}`);

            // set slashing, planned in 30 days from now
            const plannedSlashingTimestamp = Utils.addDaysToTimestamp(cometParameters.blockTimestamp, 30);
            try {
                await accountManager.setSlashing(accountId.toBytes(), validatorNodeHash, plannedSlashingTimestamp);
            }
            catch (error) {
                this.logger.error(`setSlashing() failed with the following error:`);
                this.logger.error(String(error));
            }
        }

        // build the validator set update
        await this.buildValidatorSetUpdate(globalState);

        // if this is the first block of the day, apply daily updates
        if (currentBlockDayTs != previousBlockDayTs) {
            this.logger.info('First block of the day: applying daily updates');

            // save the timestamp in state.newDayTimestamp so that StorageCleaner is triggered
            globalState.setNewDayTimestamp(currentBlockDayTs);

            const dailyTasks = [
                this.updateVestingLocks,
                this.updateEscrowLocks,
                // slashing runs before the unlocks so that a pending unlock cannot release slashable tokens (F-10)
                this.applyNodeSlashing,
                this.applyNodeStakingUnlocks,
                this.purgeDataFileTable,
            ];
            for (const task of dailyTasks) {
                try {
                    await task.call(this, globalState, cometParameters);
                }
                catch (error) {
                    this.logger.error(`daily update failed with the following error:`);
                    this.logger.error(String(error));
                }
            }
        }
    }

    /**
     * Builds the validator set update by comparing what is currently declared on the Comet side
     * with the voting powers computed from the virtual blockchains.
     */
    private async buildValidatorSetUpdate(globalState: GlobalState) {
        const database = globalState.getCachedDatabase();

        // Get the list of voting powers currently declared on the Comet side, indexed by key.
        const cometRecords = new Map<string, ValidatorSet>();
        const validatorSetKeys = await database.getKeys(LevelDbTable.VALIDATOR_SET);
        for (const key of validatorSetKeys) {
            const record = await database.getValidatorSet(key);
            if (record === undefined) {
                throw new Error(`failed to load record from VALIDATOR_SET`);
            }
            cometRecords.set(this.getValidatorSetKeyId(record), record);
        }

        // Get the list of validator nodes, from the ABCI perspective.
        // VALIDATOR_INDEX only contains the nodes approved by the governance at some point (see
        // validatorNodeApprovalCallback), so its size is not controlled by arbitrary users.
        // The key comes from the last VN_COMETBFT_PUBLIC_KEY_DECLARATION section.
        // The voting power is computed according to:
        // - the staking lock for the node (floored amount in CMTS)
        // - the last VN_APPROVAL section
        const abciList: ValidatorSet[] = [];
        const validatorNodeKeys = await database.getKeys(LevelDbTable.VALIDATOR_INDEX);
        for (const key of validatorNodeKeys) {
            const nodeVb = await globalState.loadValidatorNodeVirtualBlockchain(Hash.from(key));
            const approved = nodeVb.getInternalState().getLastKnownApprovalStatus();
            // an unapproved node has no voting power whatever its stake: skip the organization and account loads
            const stakingAmount = approved ? await this.getValidatorNodeStakingAmount(globalState, nodeVb) : 0;
            const votingPower = approved ? Math.max(0, Math.floor(CMTSToken.createAtomic(stakingAmount).getAmountAsCMTS())) : 0;
            const pubKeyDeclaration = await nodeVb.getCometbftPublicKeyDeclaration();
            const b64 = EncoderFactory.bytesToBase64Encoder();
            const publicKeyBytes = b64.decode(pubKeyDeclaration.cometbftPublicKey);
            abciList.push({
                validatorNodeHash: key,
                publicKeyType: pubKeyDeclaration.cometbftPublicKeyType,
                publicKeyBytes,
                votingPower,
            });
        }

        // Sanity check: there should never be a Comet record with a non-zero voting power that does not exist in the
        // ABCI records. (Records with a null power may legitimately belong to nodes already pruned from the index.)
        const abciKeyIds = new Set(abciList.map((abciRecord) => this.getValidatorSetKeyId(abciRecord)));
        for (const [keyId, cometRecord] of cometRecords) {
            if (cometRecord.votingPower !== 0 && !abciKeyIds.has(keyId)) {
                throw new Error(`PANIC - A node declared in the Comet validator set is not referenced on the ABCI side`);
            }
        }

        // Search for records in the ABCI list that do not have the same voting power or do not exist in the Comet list.
        // For each of them, update the VALIDATOR_SET table and push an entry into this.validatorSetUpdates which will
        // eventually be passed to Comet in finalizeBlock.
        for (const abciRecord of abciList) {
            const cometRecord = cometRecords.get(this.getValidatorSetKeyId(abciRecord));
            const abciVotingPower = abciRecord.votingPower;
            const cometVotingPower = cometRecord?.votingPower ?? 0;
            if (cometVotingPower !== abciVotingPower) {
                this.logger.info(
                    `Validator set update: key type = ${abciRecord.publicKeyType}, public key = ${Utils.binaryToHexa(abciRecord.publicKeyBytes)}, voting power = ${abciVotingPower}, previous value = ${cometVotingPower}`
                );
                const cometAddress = CometBFTPublicKeyConverter.convertRawPublicKeyIntoAddress(abciRecord.publicKeyBytes);
                await database.putValidatorSet(cometAddress, abciRecord);
                const pubKeyType = ABCI_TO_COMET_KEY_TYPE_MAPPING[abciRecord.publicKeyType];
                if (pubKeyType === undefined) {
                    throw new Error(`unable to convert key type '${abciRecord.publicKeyType}'`);
                }
                const validatorSetUpdateEntry: CometValidatorSetUpdate = {
                    power: abciVotingPower,
                    pub_key_type: pubKeyType,
                    pub_key_bytes: abciRecord.publicKeyBytes,
                };
                this.validatorSetUpdates.push(validatorSetUpdateEntry);
            }
            else if (abciVotingPower === 0) {
                // Both sides agree on a null power: Comet has been told (or never needed to be told) that this node
                // is not a validator. It no longer needs to be scanned at each block. It is re-indexed if the
                // governance approves it again. A node whose power has just changed is never pruned in the same pass.
                await globalState.removeNodeVirtualBlockchainIndex(abciRecord.validatorNodeHash);
            }
        }
    }

    private getValidatorSetKeyId(record: ValidatorSet): string {
        return `${record.publicKeyType}:${Utils.binaryToHexa(record.publicKeyBytes)}`;
    }

    /**
     * Updates vesting locks: applies linear vesting.
     */
    private async updateVestingLocks(globalState: GlobalState, cometParameters: GlobalStateUpdateCometParameters) {
        const database = globalState.getCachedDatabase();
        const accountManager = globalState.getAccountManager();
        const currentBlockDayTs = Utils.addDaysToTimestamp(cometParameters.blockTimestamp, 0);
        const accountsWithVestingLocksIdentifiers = await database.getKeys(LevelDbTable.ACCOUNTS_WITH_VESTING_LOCKS);

        for(const accountHash of accountsWithVestingLocksIdentifiers) {
            this.logger.info(`Applying linear vesting for account ${Utils.binaryToHexa(accountHash)}`);
            try {
                await accountManager.applyLinearVesting(accountHash, currentBlockDayTs);
            }
            catch (err) {
                this.logger.error(`linear vesting updater failed for account ${accountHash}`);
                this.logger.error(String(err));
            }
        }
    }

    /**
     * Updates escrow locks: sends back the funds in case of expiration.
     */
    private async updateEscrowLocks(globalState: GlobalState, cometParameters: GlobalStateUpdateCometParameters) {
        const database = globalState.getCachedDatabase();
        const accountManager = globalState.getAccountManager();
        const blockHeight = cometParameters.blockHeight;
        const currentBlockDayTs = Utils.addDaysToTimestamp(cometParameters.blockTimestamp, 0);
        const escrowIdentifiers = await database.getKeys(LevelDbTable.ESCROWS);

        for(const id of escrowIdentifiers) {
            try {
                await accountManager.updateExpiredEscrow(
                    id,
                    currentBlockDayTs,
                    blockHeight,
                );
            }
            catch (err) {
                this.logger.error(`escrow update failed - identifier = ${id}`);
                this.logger.error(String(err));
            }
        }
    }

    /**
     * Updates node staking locks: unlocks the funds in case of expiration of the unstaking period.
     */
    private async applyNodeStakingUnlocks(globalState: GlobalState, cometParameters: GlobalStateUpdateCometParameters) {
        const database = globalState.getCachedDatabase();
        const currentBlockDayTs = Utils.addDaysToTimestamp(cometParameters.blockTimestamp, 0);
        const accountsWithStakingLocksIdentifiers = await database.getKeys(LevelDbTable.ACCOUNTS_WITH_STAKING_LOCKS);
        const accountManager = globalState.getAccountManager();

        for(const accountHash of accountsWithStakingLocksIdentifiers) {
            try {
                await accountManager.applyNodeStakingUnlocks(accountHash, currentBlockDayTs);
            }
            catch (err) {
                this.logger.error(`node staking unlock failed for account ${accountHash}`);
                this.logger.error(String(err));
            }
        }
    }

    /**
     * Applies slashing of nodes for which the grace period has expired.
     */
    private async applyNodeSlashing(globalState: GlobalState, cometParameters: GlobalStateUpdateCometParameters) {
        const database = globalState.getCachedDatabase();
        const currentBlockDayTs = Utils.addDaysToTimestamp(cometParameters.blockTimestamp, 0);
        const accountsWithStakingLocksIdentifiers = await database.getKeys(LevelDbTable.ACCOUNTS_WITH_STAKING_LOCKS);
        const accountManager = globalState.getAccountManager();

        for(const accountHash of accountsWithStakingLocksIdentifiers) {
            try {
                await accountManager.applyNodeSlashing(accountHash, currentBlockDayTs);
            }
            catch (err) {
                this.logger.error(`node slashing failed for account ${accountHash}`);
                this.logger.error(String(err));
            }
        }
    }

    /**
     * Removes expired entries in the DATA_FILE table.
     * Unlike the physical removal of data files which is performed in commit() and only serves to free up disk space,
     * this operation is part of the consensus as it modifies the set of files used in the storage challenges.
     */
    private async purgeDataFileTable(globalState: GlobalState, cometParameters: GlobalStateUpdateCometParameters) {
        const currentBlockDayTs = Utils.addDaysToTimestamp(cometParameters.blockTimestamp, 0);
        const cachedStorage = globalState.getCachedStorage();
        await cachedStorage.purgeDataFileTable(currentBlockDayTs);
    }

    async updateGlobalStateOnMicroblockDuringGenesis(
        globalState: GlobalState,
        virtualBlockchain: VirtualBlockchain,
        microblock: Microblock,
        cometParameters: GlobalStateUpdateCometParameters,
        transaction: Uint8Array
    ) {
        if (virtualBlockchain instanceof AccountVb) {
            // we handle the token issuance case explicitly here
            const accountManager = globalState.getAccountManager();
            const accountVb = virtualBlockchain;
            const hasTokenIssuanceSection = microblock.hasSection(
                SectionType.ACCOUNT_TOKEN_ISSUANCE,
            );
            if (hasTokenIssuanceSection) {
                await this.handleTokenIssuance(accountManager, accountVb, microblock);
            }

            // we handle other cases using the shared account update method
            await this.handleAccountUpdate(globalState, virtualBlockchain, microblock, 0);
        } else if (virtualBlockchain instanceof ValidatorNodeVb) {
            await this.handleValidatorNodeUpdate(globalState, virtualBlockchain, microblock);
        }

        if (virtualBlockchain instanceof ProtocolVb) {
            await this.handleProtocolUpdate(virtualBlockchain, microblock);
        }

        // update the statistics
        const numberOfSectionsInMicroblock: number = microblock.getNumberOfSections();
        this.blockSectionCount += numberOfSectionsInMicroblock;
        this.blockSizeInBytes += transaction.length;
        this.totalFees += 0;
        if (virtualBlockchain.getHeight() == 1) {
            this.newObjectCounts[virtualBlockchain.getType()] += 1;
        }
        const vbId = virtualBlockchain.getId();
        const vbType = virtualBlockchain.getType();
        const height = virtualBlockchain.getHeight();
        this.processedAndAcceptedMicroblocks.push({
            hash: microblock.getHashAsBytes(), //vb.currentMicroblock.hash,
            vbId,
            vbType,
            height,
            size: transaction.length,
            sectionCount: numberOfSectionsInMicroblock,
        });

        // store the virtual blockchain local state and microblock in buffer
        await globalState.storeMicroblockHashInMerkleTree(virtualBlockchain, microblock);
        await globalState.storeVirtualBlockchainState(virtualBlockchain);
        await globalState.storeMicroblock(
            await virtualBlockchain.getExpirationDay(),
            virtualBlockchain,
            microblock,
            transaction,
        );

        if (height === 1) {
            // if this is the genesis microblock of the Protocol VB, save its ID in CHAIN_INFORMATION
            if (vbType === CHAIN.VB_PROTOCOL) {
                await globalState.storeProtocolVirtualBlockchainIdentifier(vbId);
            }
            // NB: validator nodes are NOT indexed on creation (creation is permissionless): they are added to
            // VALIDATOR_INDEX when approved by the governance, see validatorNodeApprovalCallback().
        }
    }

    /**
     * Note: this method SHOULD not be called except for the genesis block processing.
     * @private
     */
    private async handleTokenIssuance(
        accountManager: AccountManager,
        accountVb: AccountVb,
        microblock: Microblock,
    ) {
        // recover the public key defined in the account
        const issuerPublicKey = await accountVb.getPublicKey();

        // we ensure the public key is available, otherwise raise an exception (implicit)
        await accountManager.checkPublicKeyAvailabilityOrFail(
            await issuerPublicKey.getPublicKeyAsBytes(),
        );

        // we now perform the token transfer ex nihilo
        for (const [sectionIndex, section] of microblock.getAllSections().entries()) {
            if (section.type !== SectionType.ACCOUNT_TOKEN_ISSUANCE) continue;
            const { amount } = section;
            const accountId = accountVb.getId();
            const tokenTransfer: Transfer = {
                type: ECO.BK_SENT_ISSUANCE,
                payerAccount: null,
                payeeAccount: accountId,
                amountAsAtomics: amount,
                feesAsAtomics: 0,
            };
            const chainReference: ChainReference = {
                type: ChainReferenceType.SECTION,
                microblockHash: microblock.getHash().toBytes(),
                sectionIndex,
            };

            this.logger.debug(`Proceeding to token issuance of ${CMTSToken.createAtomic(amount).toString()} for account ${Utils.binaryToHexa(accountId)}`)
            await accountManager.tokenTransfer(
                tokenTransfer,
                chainReference,
                microblock.getTimestamp(), //context.timestamp,
            );

            await accountManager.saveAccountByPublicKey(
                accountId,
                await issuerPublicKey.getPublicKeyAsBytes(),
            );
        }
    }

    private async handleProtocolUpdate(virtualBlockchain: ProtocolVb, microblock: Microblock) {
        for (const section of microblock.getAllSections()) {
            const sectionType = section.type;
            if (sectionType === SectionType.PROTOCOL_CONSENSUS_PARAMETERS) {
                this.consensusParamsUpdate = section.params;
            }
        }
    }

    /**
     * Applies the microblock to the state. If it is rejected (an error is thrown), every modification
     * made to the state while processing it is rolled back before the error is rethrown.
     */
    async updateGlobalStateOnMicroblock(
        globalState: GlobalState,
        virtualBlockchain: VirtualBlockchain,
        microblock: Microblock,
        cometParameters: GlobalStateUpdateCometParameters,
        transaction: Uint8Array,
    ) {
        globalState.createSavepoint();
        const statistics = {
            newObjectCounts: [...this.newObjectCounts],
            acceptedMicroblockCount: this.processedAndAcceptedMicroblocks.length,
            totalFees: this.totalFees,
            blockSizeInBytes: this.blockSizeInBytes,
            blockSectionCount: this.blockSectionCount,
        };
        try {
            await this.applyMicroblockToState(globalState, virtualBlockchain, microblock, cometParameters, transaction);
        } catch (error) {
            globalState.rollbackToSavepoint();
            this.newObjectCounts = statistics.newObjectCounts;
            this.processedAndAcceptedMicroblocks.length = statistics.acceptedMicroblockCount;
            this.totalFees = statistics.totalFees;
            this.blockSizeInBytes = statistics.blockSizeInBytes;
            this.blockSectionCount = statistics.blockSectionCount;
            throw error;
        }
        globalState.releaseSavepoint();
    }

    private async applyMicroblockToState(
        globalState: GlobalState,
        virtualBlockchain: VirtualBlockchain,
        microblock: Microblock,
        cometParameters: GlobalStateUpdateCometParameters,
        transaction: Uint8Array,
    ) {
        this.logger.info(`Updating global state with microblock: ${microblock.getHash().encode()}`);

        // we ignore the microblock if it declares a new protocol VB state and there is already one defined
        const isDeclaringNewProtocolVb = microblock.hasSection(SectionType.PROTOCOL_CREATION);
        if (isDeclaringNewProtocolVb) {
            const isProtocolVbAlreadyDefined = await globalState.isProtocolVbDefined();
            if (isProtocolVbAlreadyDefined) {
                throw new Error(
                    `Microblock ${microblock.getHash().encode()} redeclares a protocol VB`,
                )
            }
        }

        // we reject the microblock if the microblock does not define the fees payer account
        // or if the fees payer account does not have enough tokens to publish the microblock
        if (!microblock.isFeesPayerAccountDefined()) {
            throw new Error(
                `Microblock ${microblock.getHash().encode()} does not specify fees payer account`,
            );
        }

        // we reject the microblock if one of the following cases fails:
        const feesPayerAccountId = microblock.getFeesPayerAccount();
        const accountManager = globalState.getAccountManager();

        // case 1: The fees payer account is defined in the microblock but does not exist (fast case)
        const feesPayerAccountExists = await accountManager.isAccountDefinedByAccountId(feesPayerAccountId);
        if (!feesPayerAccountExists) {
            throw new Error('Specified fees payer account does not exist');
        }

        // case 2: The fees payer account does not have enough tokens to pay (fast case)
        const feesPayerAccountBalance = await accountManager.getAccountBalanceByAccountId(feesPayerAccountId);
        const gas = microblock.getGas();
        const gasPrice = microblock.getGasPrice();
        const feesToPay = gasPrice.mul(gas);

        if (feesToPay.isZero()) {
            console.log("gas", gas);
            console.log("gasPrice", gasPrice);
            console.log("feesToPay", feesToPay);
            throw new Error(`Fees are set to zero, which is only allowed in genesis block`);
        }

        // the expiration day is a timestamp in seconds
        const expirationDay = await virtualBlockchain.getExpirationDay();
        if (expirationDay !== 0) {
            const virtualBlockchainType = virtualBlockchain.getType();
            if (virtualBlockchainType !== VirtualBlockchainType.APP_LEDGER_VIRTUAL_BLOCKCHAIN) {
                throw new Error(`Virtual blockchains other than application ledgers may not have an expiration day`);
            }
            if (cometParameters.blockTimestamp > expirationDay) {
                throw new Error(`This virtual blockchain has expired: no more microblock can be added`);
            }
        }
        const hasEnoughTokensToPublish = feesPayerAccountBalance.isGreaterThan(feesToPay);
        this.logger.debug(`expiration day: ${expirationDay}, fees to pay: ${feesToPay.toString()}`);
        if (!hasEnoughTokensToPublish) {
            throw new Error(
                `Insufficient funds to publish microblock: expected at least ${feesToPay.toString()}, got ${feesPayerAccountBalance.toString()} on account`,
            );
        }

        const feesToPayAsAtomics = feesToPay.getAmountAsAtomic();

        // Case 3: The fees payer account does not have signed the microblock (possibly slower case)
        const feesPayerAccountPublicKey = await globalState.getAccountPublicKeyByAccountId(feesPayerAccountId);
        const hasFeesPayerAccountSignedMicroblock = await microblock.verify(feesPayerAccountPublicKey);
        if (!hasFeesPayerAccountSignedMicroblock) {
            throw new Error('Specified fees payer account did not sign the microblock');
        }

        // Case 4: The fees payer account is allowed to write on the virtual blockchain
        // The virtual blockchain received here has ALREADY been updated with the sections of this microblock
        // (see MicroblockConsistencyChecker). Authorization must never depend on what the microblock itself grants
        // (e.g. ALLOWED_ADDITIONAL_WRITER), so for existing virtual blockchains we authorize against the
        // state loaded from the database, which is only updated after all checks (see storeVirtualBlockchainState below).
        const isGenesisMicroblock = microblock.getHeight() === 1;
        let authorizationVb: VirtualBlockchain = virtualBlockchain;
        if (!isGenesisMicroblock) {
            authorizationVb = await globalState.loadVirtualBlockchain(Hash.from(virtualBlockchain.getId()));
            if (authorizationVb.getType() !== virtualBlockchain.getType()) {
                throw new Error(`Virtual blockchain type mismatch while checking write permission`);
            }
        }
        const isAllowedToWrite = await this.isAccountIdAllowedToWriteOnVirtualBlockchain(
            feesPayerAccountId,
            authorizationVb,
            microblock,
            globalState
        );
        if (!isAllowedToWrite) {
            const errMsg = `Fees payer account ${Utils.binaryToHexa(feesPayerAccountId)} is not allowed to write on virtual blockchain ${virtualBlockchain.getType()}`;
            this.logger.info(errMsg);
            throw new Error(errMsg);
        }

        if (virtualBlockchain instanceof AccountVb) {
            await this.handleAccountUpdate(
                globalState,
                virtualBlockchain,
                microblock,
                feesToPayAsAtomics,
            );
        } else if (virtualBlockchain instanceof ValidatorNodeVb) {
            await this.handleValidatorNodeUpdate(globalState, virtualBlockchain, microblock);
        } else if (virtualBlockchain instanceof ProtocolVb) {
            await this.handleProtocolUpdate(virtualBlockchain, microblock);
        }

        // we are now sure that the fees payer account has enough tokens, so we proceed to the transfer of tokens
        // to the fees payer account.
        const feesPayeeAccount = Economics.getSpecialAccountTypeIdentifier(ECO.ACCOUNT_BLOCK_FEES);
        this.logger.debug(
            `Send fees from ${Utils.binaryToHexa(feesPayerAccountId)} to ${Utils.binaryToHexa(feesPayeeAccount)}`,
        );
        const sentAt = cometParameters.blockTimestamp;
        await accountManager.tokenTransfer(
            {
                type: ECO.BK_PAID_TX_FEES,
                payerAccount: feesPayerAccountId,
                payeeAccount: feesPayeeAccount,
                amountAsAtomics: feesToPay.getAmountAsAtomic(),
                feesAsAtomics: 0,
            },
            {
                type: ChainReferenceType.MICROBLOCK,
                microblockHash: microblock.getHash().toBytes(),
            },
            sentAt,
        );

        // update the statistics
        const numberOfSectionsInMicroblock: number = microblock.getNumberOfSections();
        const height = virtualBlockchain.getHeight();
        const vbType = virtualBlockchain.getType();
        const vbId = virtualBlockchain.getId();
        this.blockSectionCount += numberOfSectionsInMicroblock;
        this.blockSizeInBytes += transaction.length;
        this.totalFees += feesToPay.getAmountAsAtomic();
        if (height === 1) {
            this.newObjectCounts[vbType] += 1;
        }
        this.processedAndAcceptedMicroblocks.push({
            hash: microblock.getHashAsBytes(),
            vbId,
            vbType,
            height,
            size: transaction.length,
            sectionCount: numberOfSectionsInMicroblock,
        });

        // store the virtual blockchain local state and microblock in buffer
        await globalState.storeMicroblockHashInMerkleTree(virtualBlockchain, microblock);
        await globalState.storeVirtualBlockchainState(virtualBlockchain);
        await globalState.storeMicroblock(
            await virtualBlockchain.getExpirationDay(),
            virtualBlockchain,
            microblock,
            transaction,
        );
    }

    async finalizeBlockApproval(globalState: GlobalState, request: RequestFinalizeBlock) {
        const blockHeight: number = Number(request.height);
        const blockTimestamp: number = CometBFTUtils.convertDateInTimestamp(request.time);//Number(request.time?.seconds ?? 0);

        // Extract the votes of validators involved in the publishing of this block.
        // Then proceed to the payment of the validators.
        await this.dispatchFeesAmongValidators(globalState, request);

        await this.storeBlockContentInBuffer(
            globalState,
            blockHeight,
            this.processedAndAcceptedMicroblocks,
        );

        await this.storeModifiedAccountsInBuffer(
            globalState,
            blockHeight,
        );

        const database = globalState.getCachedDatabase();
        const chainInfoObject = await database.getChainInformation();
        chainInfoObject.height = blockHeight;
        chainInfoObject.lastBlockTimestamp = blockTimestamp;
        chainInfoObject.microblockCount += this.processedAndAcceptedMicroblocks.length;
        chainInfoObject.objectCounts = chainInfoObject.objectCounts.map(
            (count, ndx) => count + this.newObjectCounts[ndx],
        );
        await database.putChainInformation(chainInfoObject);

        const applicationStateHashes = await globalState.getApplicationStateHashes();

        const hashesSummary = [
            { label: 'VBR', hash: applicationStateHashes.vbRadixHash },
            { label: 'TKR', hash: applicationStateHashes.tokenRadixHash },
            { label: 'RDX', hash: applicationStateHashes.radixHash },
            { label: 'STO', hash: applicationStateHashes.storageHash },
            { label: 'APP', hash: applicationStateHashes.appHash },
        ]
        .map((obj) =>
            `${obj.label}:${Utils.binaryToHexa(obj.hash.slice(0, 2))}⋯${Utils.binaryToHexa(obj.hash.slice(-2))}`
        ).join('/');

        this.logger.info(`State hashes: ${hashesSummary}`);

        await this.storeBlockInformationInBuffer(
            globalState,
            blockHeight,
            request.hash,
            blockTimestamp,
            request.proposer_address,
            applicationStateHashes,
            this.blockSizeInBytes,
            request.txs.length,
        );

        return applicationStateHashes.appHash;
    }

    /**
     * This method checks whether the specified account is allowed to write on the specified virtual blockchain.
     * @param accountId The account id to check
     * @param vb The virtual blockchain to check
     * @private
     */
    private async isAccountIdAllowedToWriteOnVirtualBlockchain(accountId: Uint8Array, vb: VirtualBlockchain, mb: Microblock, globalState: GlobalState) {
        if (vb instanceof AccountVb) {
            // Case 1 - Account creation
            // Anyone can create an account, the only limitation is to have enough fees but this verification
            // is not performed here.
            const containsAccountCreationSection = mb.hasSection(SectionType.ACCOUNT_CREATION);
            const isFirstBlock = mb.getHeight() == 1;
            if (containsAccountCreationSection && isFirstBlock) return true;

            // Case 2 - Escrow settlement
            // This case is deprecated. Agents are now supposed to write the ACCOUNT_ESCROW_SETTLEMENT on their own VB.
            // NB: If there's a ACCOUNT_ESCROW_SETTLEMENT section, the microblock may only contain that section and the
            // signature. This is enforced by AccountMicroblockStructureChecker.
        }

        // Case 3 - Validator node approval update and slashing cancellation
        // Only the governance is allowed to sign.
        // NB: If there's a VN_APPROVAL or a VN_SLASHING_CANCELLATION section, the microblock may only contain that
        // section and the signature. This is enforced by ValidatorNodeMicroblockStructureChecker.
        if (vb instanceof ValidatorNodeVb) {
            const isApproving: boolean = mb.hasSection(SectionType.VN_APPROVAL);
            const isCancellingSlashing: boolean = mb.hasSection(SectionType.VN_SLASHING_CANCELLATION);
            if (isApproving || isCancellingSlashing) {
                const protocolState = await globalState.getProtocolState();
                const protocolStateObject = protocolState.toObject();
                const governanceOrgID = protocolStateObject.organizationId;
                const governanceOrgVb = await globalState.loadOrganizationVirtualBlockchain(Hash.from(governanceOrgID));
                const governanceAccountId = governanceOrgVb.getAccountId();
                const isGovernanceAccount = Utils.binaryIsEqual(governanceAccountId.toBytes(), accountId);
                return isGovernanceAccount;
            }
        }

        // Case 4 - Creation of an application ledger
        // The creator must be the owner of the application. The list of additional writers is deliberately ignored
        // here: for a genesis microblock it is declared by the very microblock being authorized.
        if (
            vb.getType() === VirtualBlockchainType.APP_LEDGER_VIRTUAL_BLOCKCHAIN &&
            mb.getHeight() === 1
        ) {
            const ownerId = await vb.getVirtualBlockchainOwnerId();
            return Utils.binaryIsEqual(ownerId.toBytes(), accountId);
        }

        // Case 5 (default) - The virtual blockchain decides (on its state before this microblock, except for genesis)
        return vb.isAccountIdAllowedToWrite(Hash.from(accountId))
    }

    getCometValidatorSetUpdates(): CometValidatorSetUpdate[] {
        return this.validatorSetUpdates;
    }

    getCometConsensusParamsUpdate(): ConsensusParams | null {
        return this.consensusParamsUpdate;
    }

    private async storeBlockInformationInBuffer(
        state: GlobalState,
        height: number,
        hash: Uint8Array,
        timestamp: number,
        proposerAddress: Uint8Array,
        applicationStateHashes: ApplicationStateHashes,
        size: number,
        microblockCount: number,
    ) {
        const db = state.getCachedDatabase();
        await db.putBlockInformation(
            height,
            {
                hash,
                timestamp,
                proposerAddress,
                applicationStateHashes,
                size,
                microblockCount,
            }
        )
        //await db.putObject(LevelDbTable.BLOCK_INFORMATION, this.heightToTableKey(height), );
    }

    private async storeBlockContentInBuffer(
        state: GlobalState,
        height: number,
        microblocks: ProcessedMicroblock[],
    ) {
        const db = state.getCachedDatabase();
        await db.putBlockContent(height, { microblocks });
    }

    private async storeModifiedAccountsInBuffer(
        state: GlobalState,
        height: number,
    ) {
        const db = state.getCachedDatabase();
        const accountManager = state.getAccountManager();
        const modifiedAccounts = accountManager.getModifiedAccounts();
        this.logger.info(`${modifiedAccounts.length} account(s) were modified`);
        await db.putBlockModifiedAccounts(height, { modifiedAccounts });
    }

    private heightToTableKey(height: number) {
        return LevelDb.convertHeightToTableKey(height);
    }

    private async dispatchFeesAmongValidators(state: GlobalState, request: RequestFinalizeBlock) {
        this.logger.info(`Dispatch fees among validators`);
        const feesAccountIdentifier = Economics.getSpecialAccountTypeIdentifier(
            ECO.ACCOUNT_BLOCK_FEES,
        );
        const accountManager = state.getAccountManager();
        const feesAccountInfo: AccountInformation =
            await accountManager.loadAccountInformation(feesAccountIdentifier);
        const pendingFees = feesAccountInfo.state.balance;

        // we stop if there is no fees to pay
        if (!pendingFees) {
            this.logger.info('No fees to dispatch: Done');
            return;
        }

        const validatorAccounts: Uint8Array[] = [];
        const validatorStakes : number[] = [];
        const votes = request.decided_last_commit?.votes || [];
        const stateDb = state.getCachedDatabase();

        this.logger.debug(`${votes.length} vote(s)`);

        for (const vote of votes) {
            // TODO: figure out why vote.block_id_flag is not an integer
            // if (vote.block_id_flag === BlockIDFlag.BLOCK_ID_FLAG_COMMIT ) {
            if ((vote.block_id_flag).toString() == 'BLOCK_ID_FLAG_COMMIT') {
                // skip if validator field not set in the vote
                if (vote.validator == null) {
                    this.logger.warn(`Received undefined validator in commit vote: skipping vote`);
                    continue;
                }

                const address = Utils.bufferToUint8Array(vote.validator.address);
                const nodeByAddress = await stateDb.getValidatorSet(address);

                if(nodeByAddress === undefined) {
                    this.logger.error(`Unknown validator address ${Utils.binaryToHexa(address)}`);
                    continue;
                }

                const validatorNodeHash = nodeByAddress.validatorNodeHash;

                if (!validatorNodeHash) {
                    this.logger.error(`unknown validator address ${Utils.binaryToHexa(address)}`);
                    continue;
                }
                if (Utils.binaryIsEqual(validatorNodeHash, Utils.getNullHash())) {
                    this.logger.warn(
                        `validator address ${Utils.binaryToHexa(address)} is not yet linked to a validator node VB`,
                    );
                    continue;
                }

                const validatorNode = await state.loadValidatorNodeVirtualBlockchain(
                    new Hash(validatorNodeHash),
                );

                const accountId = await this.getAccountIdFromValidatorNode(validatorNode);
                this.logger.debug(`adding validator node with account ${accountId.encode()}`);

                const validatorId = accountId.toBytes();
                validatorAccounts.push(validatorId);
                validatorStakes.push(await accountManager.getStakedAmount(accountId))
            }
        }

        // ensure that we have enough validators
        const nValidators = validatorAccounts.length;
        if (nValidators === 0) {
            this.logger.warn('empty list of validator accounts: fees payment is delayed');
            return;
        }

        const blockHeight: number = Number(request.height);
        this.logger.info(
            `${pendingFees} to be dispatched among ${nValidators} validators (height=${blockHeight})`,
        );
        const feesDispatcher = new FeesDispatcher(pendingFees, validatorStakes, blockHeight);
        const timeInRequest: number = CometBFTUtils.convertDateInTimestamp(request.time);//Number(request.time?.seconds ?? defaultTimestamp);
        const feesInAtomisToDispatchForEachValidator = feesDispatcher.dispatch();
        for (let index = 0; index < nValidators; index++) {
            // get the fees to pay to this validator
            const feesToSendToThisValidator = feesInAtomisToDispatchForEachValidator[index];
            if (!Number.isInteger(feesToSendToThisValidator)) {
                this.logger.fatal(`Fees to send to validator #${index} is not an integer: ${feesToSendToThisValidator}`);
                continue;
            }

            if (feesToSendToThisValidator < 0) {
                this.logger.fatal(`feesAccountIdentifier is negative: ${feesToSendToThisValidator}`);
                continue;
            }

            const validatorAccountId = validatorAccounts[index];
            this.logger.info(`paying ${feesToSendToThisValidator} to validator ${Utils.binaryToHexa(validatorAccountId)}`);

            await accountManager.tokenTransfer(
                {
                    type: ECO.BK_PAID_BLOCK_FEES,
                    payerAccount: feesAccountIdentifier,
                    payeeAccount: validatorAccounts[index],
                    amountAsAtomics: feesToSendToThisValidator,
                    feesAsAtomics: 0,
                },
                {
                    type: ChainReferenceType.BLOCK,
                    height: blockHeight - 1,
                },
                timeInRequest,
            );
        }
    }

    private async getAccountIdFromValidatorNode(validatorNode: ValidatorNodeVb) {
        const orgVb = await validatorNode.getOrganizationVirtualBlockchain();
        return orgVb.getAccountId();
    }

    private async handleAccountUpdate(
        globalState: GlobalState,
        accountVb: AccountVb,
        microblock: Microblock,
        feesAsAtomics: number,
    ): Promise<void> {
        const accountManager = globalState.getAccountManager();

        for (const [sectionIndex, section] of microblock.getAllSections().entries()) {
            const sectionType = section.type;

            // check public key rotation (the public key of the first microblock is handled with the account creation)
            if (sectionType === SectionType.ACCOUNT_PUBLIC_KEY && microblock.getHeight() > 1) {
                const accountId = accountVb.getId();
                // the previous key is read from the stored state of the account, which is only updated after all
                // checks (the microblock itself has been verified against this previous key)
                const previousPublicKey = await globalState.getAccountPublicKeyByAccountId(accountId);
                const previousKeyBytes = await previousPublicKey.getPublicKeyAsBytes();
                const newKeyBytes = section.publicKey;
                if (!Utils.binaryIsEqual(previousKeyBytes, newKeyBytes)) {
                    this.logger.debug(`Rotating the public key of account ${Utils.binaryToHexa(accountId)}`);
                    await accountManager.checkPublicKeyAvailabilityOrFail(newKeyBytes);
                    await accountManager.deleteAccountByPublicKey(previousKeyBytes);
                    await accountManager.saveAccountByPublicKey(accountId, newKeyBytes);
                }
            }

            // check account creation
            if (sectionType === SectionType.ACCOUNT_CREATION) {
                // extract data from the account creation section
                const { sellerAccount, amount } = section;

                // checking the availability of the public key
                const accountPublicKey = await accountVb.getPublicKey();
                await accountManager.checkPublicKeyAvailabilityOrFail(
                    await accountPublicKey.getPublicKeyAsBytes(),
                );

                // reject if the seller account is not the fees payer account
                const feesPayerAccountId = microblock.getFeesPayerAccount();
                if (!Utils.binaryIsEqual(sellerAccount, feesPayerAccountId)) {
                    throw new Error(`Seller account ${Utils.binaryToHexa(sellerAccount)} is not the fees payer account ${Utils.binaryToHexa(feesPayerAccountId)}`);
                }

                const createdAccountId = accountVb.getId();
                this.logger.debug(`Creating account ${Utils.binaryToHexa(createdAccountId)} with ${CMTSToken.createAtomic(amount).toString()} from account ${Utils.binaryToHexa(sellerAccount)}`);
                await accountManager.tokenTransfer(
                    {
                        type: ECO.BK_SALE,
                        payerAccount: sellerAccount,
                        payeeAccount: createdAccountId,
                        amountAsAtomics: amount,
                        feesAsAtomics,
                    },
                    {
                        type: ChainReferenceType.SECTION,
                        microblockHash: microblock.getHash().toBytes(),
                        sectionIndex,
                    },
                    microblock.getTimestamp(),
                );

                await accountManager.saveAccountByPublicKey(
                    createdAccountId,
                    await accountPublicKey.getPublicKeyAsBytes(),
                );
            }

            // check token standard transfers
            if (sectionType === SectionType.ACCOUNT_TRANSFER) {
                const { account, amount, publicReference, privateReference } = section;
                const accountIdSendingTokens = accountVb.getId();
                this.logger.debug(`Transferring ${CMTSToken.createAtomic(amount).toString()} from account ${Utils.binaryToHexa(accountIdSendingTokens)} to account ${Utils.binaryToHexa(account)}`)
                await accountManager.tokenTransfer(
                    {
                        type: ECO.BK_SENT_PAYMENT,
                        payerAccount: accountVb.getId(),
                        payeeAccount: account,
                        amountAsAtomics: amount,
                        feesAsAtomics,
                    },
                    {
                        type: ChainReferenceType.SECTION,
                        microblockHash: microblock.getHash().toBytes(),
                        sectionIndex,
                    },
                    microblock.getTimestamp(),
                    publicReference,
                    privateReference,
                );
            }

            // check staking
            if (sectionType === SectionType.ACCOUNT_STAKE) {
                const { amount, objectType, objectIdentifier } = section;
                const protocolState = await globalState.getProtocolState();
                await accountManager.stake(
                    accountVb.getId(),
                    amount,
                    objectType,
                    objectIdentifier,
                    protocolState
                );
            }

            // check unstaking
            // TODO: it would be better to use the Comet block timestamp instead of the MB timestamp
            // (for the MB timestamp may already be pointing at the next day)
            if (sectionType === SectionType.ACCOUNT_UNSTAKE) {
                const { amount, objectType, objectIdentifier } = section;
                const protocolState = await globalState.getProtocolState();
                await accountManager.planUnstake(
                    accountVb.getId(),
                    amount,
                    objectType,
                    objectIdentifier,
                    microblock.getTimestamp(),
                    protocolState
                );
            }

            // check token escrow transfers
            if (sectionType === SectionType.ACCOUNT_ESCROW_TRANSFER) {
                const {
                    account,
                    amount,
                    escrowIdentifier,
                    agentAccount,
                    durationDays,
                    publicReference,
                    privateReference,
                } = section;
                await accountManager.tokenTransfer(
                    {
                        type: ECO.BK_SENT_ESCROW,
                        payerAccount: accountVb.getId(),
                        payeeAccount: account,
                        amountAsAtomics: amount,
                        feesAsAtomics,
                        escrowParameters: {
                            escrowIdentifier,
                            fundEmitterAccountId: accountVb.getId(),
                            transferAuthorizerAccountId: agentAccount,
                            startTimestamp: microblock.getTimestamp(),
                            durationDays
                        }
                    },
                    {
                        type: ChainReferenceType.SECTION,
                        microblockHash: microblock.getHash().toBytes(),
                        sectionIndex,
                    },
                    microblock.getTimestamp(),
                    publicReference,
                    privateReference,
                );
            }

            // check token escrow settlements
            if (sectionType === SectionType.ACCOUNT_ESCROW_SETTLEMENT) {
                const { escrowIdentifier, confirmed } = section;
                const chainReference: ChainReference = {
                    type: ChainReferenceType.SECTION,
                    microblockHash: microblock.getHash().toBytes(),
                    sectionIndex
                };
                await accountManager.escrowSettlement(
                    accountVb.getId(),
                    escrowIdentifier,
                    confirmed,
                    microblock.getTimestamp(),
                    chainReference
                );
            }

            // check token vesting transfers
            if (sectionType === SectionType.ACCOUNT_VESTING_TRANSFER) {
                const {
                    account,
                    amount,
                    cliffDurationDays,
                    vestingDurationDays,
                    publicReference,
                    privateReference,
                } = section;
                await accountManager.tokenTransfer(
                    {
                        type: ECO.BK_SENT_VESTING,
                        payerAccount: accountVb.getId(),
                        payeeAccount: account,
                        amountAsAtomics: amount,
                        feesAsAtomics,
                        vestingParameters: {
                            initialVestedAmountInAtomics: amount,
                            cliffStartTimestamp: microblock.getTimestamp(),
                            cliffDurationDays,
                            vestingDurationDays
                        }
                    },
                    {
                        type: ChainReferenceType.SECTION,
                        microblockHash: microblock.getHash().toBytes(),
                        sectionIndex,
                    },
                    microblock.getTimestamp(),
                    publicReference,
                    privateReference,
                );
            }
        }
    }

    private async handleValidatorNodeUpdate(
        globalState: GlobalState,
        virtualBlockchain: ValidatorNodeVb,
        microblock: Microblock,
    ) {
        for (const section of microblock.getAllSections()) {
            const sectionType = section.type;
            if (sectionType === SectionType.VN_COMETBFT_PUBLIC_KEY_DECLARATION) {
                await this.validatorNodePublicKeyDeclarationCallback(
                    globalState,
                    virtualBlockchain,
                    section,
                );
            } else if (sectionType === SectionType.VN_APPROVAL) {
                await this.validatorNodeApprovalCallback(
                    globalState,
                    virtualBlockchain,
                    section,
                );
            } else if (sectionType === SectionType.VN_SLASHING_CANCELLATION) {
                await this.validatorNodeSlashingCancellationCallback(
                    globalState,
                    virtualBlockchain,
                    section,
                );
            }
        }
    }

    private async validatorNodePublicKeyDeclarationCallback(
        globalState: GlobalState,
        vb: ValidatorNodeVb,
        section: ValidatorNodeCometbftPublicKeyDeclarationSection,
    ) {
        const database = globalState.getCachedDatabase();
        const { cometPublicKeyType, cometPublicKey } = section;
        const cometPublicKeyBytes = Base64.decodeBinary(cometPublicKey);
        const cometAddress = CometBFTPublicKeyConverter.convertRawPublicKeyIntoAddress(cometPublicKeyBytes);

        this.logger.debug(`declaration of node public key ${cometPublicKey} -> address ${Utils.binaryToHexa(cometAddress)}`);

        // ensure the node public key is not already in use by another node (O(1) lookup; a node may re-declare its own key)
        const owner = await globalState.getCometKeyOwner(cometAddress);
        if (owner !== undefined && !Utils.binaryIsEqual(owner, vb.getId())) {
            throw new Error(
                `Attempt do declare a node public key that is already in use: ${cometPublicKey}, address = ${Utils.binaryToHexa(cometAddress)}`,
            );
        }

        // additional check
        const existingNode = await database.getValidatorSet(cometAddress);
        if (existingNode !== undefined) {
            throw new Error(`Attempt do declare a node public key that is already in use: ${cometPublicKey}, address = ${Utils.binaryToHexa(cometAddress)}`);
        }

        // reserve the key for this node (even if the node is not approved yet)
        await globalState.storeCometKeyOwner(cometAddress, vb.getId());
    }

    private async validatorNodeApprovalCallback(
        globalState: GlobalState,
        vb: ValidatorNodeVb,
        section: ValidatorNodeVotingPowerUpdateSection,
    ) {
        // Only approved nodes are scanned at each block by buildValidatorSetUpdate(). Since only the governance
        // can approve a node, the size of VALIDATOR_INDEX is not under the control of arbitrary users.
        // A node whose approval is later revoked stays indexed until Comet has been told its power is 0
        // (see buildValidatorSetUpdate()), so that it really leaves the validator set.
        if (section.status) {
            await globalState.storeNodeVirtualBlockchainIndex(vb.getId());
        }
    }

    private async validatorNodeSlashingCancellationCallback(
        globalState: GlobalState,
        validatorNode: ValidatorNodeVb,
        section: ValidatorNodeSlashingCancellationSection,
    ) {
        const validatorNodeId = validatorNode.getId();
        const accountId = await this.getAccountIdFromValidatorNode(validatorNode);
        const accountManager = globalState.getAccountManager();
        await accountManager.cancelSlashing(accountId.toBytes(), validatorNodeId);
    }

    private async getValidatorNodeStakingAmount(globalState: GlobalState, validatorNode: ValidatorNodeVb) {
        // we look for the account ID of the organization owning this node and load the account state
        const accountId = await this.getAccountIdFromValidatorNode(validatorNode);
        const accountManager = globalState.getAccountManager();
        const accountInfo: AccountInformation = await accountManager.loadAccountInformation(accountId.toBytes());
        const accountState = accountInfo.state;

        // we test whether there is a staking for the validator node
        const balanceAvailability = new BalanceAvailability(
            accountState.balance,
            accountState.locks,
        );
        const nodeIdentifier = validatorNode.getIdentifier();
        const stakingAmount = balanceAvailability.getNodeStakingLockAmount(nodeIdentifier.toBytes());
        this.logger.debug(`Staking amount for validator node ${nodeIdentifier.encode()} with linked account ${accountId.encode()}: ${stakingAmount}`);
        return stakingAmount;
    }
}
