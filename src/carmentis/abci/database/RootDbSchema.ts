import * as v from 'valibot';
import { LevelDbTable } from './LevelDbTable';
import {
    uint8array,
    ChainInformationSchema,
    DataFileSchema,
    BlockInformationSchema,
    BlockContentSchema,
    BlockModifiedAccountsSchema,
    MicroblockStorageSchema,
    EscrowsSchema,
    ValidatorSetSchema,
} from '../types/valibot/db/db';
import {
    MicroblockInformationSchema,
    VirtualBlockchainStateSchema,
    AccountStateSchema,
    AccountHistoryEntrySchema,
} from '@cmts-dev/carmentis-sdk-core';

export const RootDbSchema = {
    CHAIN_INFORMATION: {
        id: LevelDbTable.CHAIN_INFORMATION,
        key: uint8array(),
        cborEncoding: true,
        value: ChainInformationSchema,
    },
    DATA_FILE: {
        id: LevelDbTable.DATA_FILE,
        key: uint8array(),
        cborEncoding: true,
        value: DataFileSchema,
    },
    VB_RADIX: {
        id: LevelDbTable.VB_RADIX,
        key: uint8array(),
        cborEncoding: false,
    },
    TOKEN_RADIX: {
        id: LevelDbTable.TOKEN_RADIX,
        key: uint8array(),
        cborEncoding: false,
    },
    BLOCK_INFORMATION: {
        id: LevelDbTable.BLOCK_INFORMATION,
        key: uint8array(),
        cborEncoding: true,
        value: BlockInformationSchema,
    },
    BLOCK_CONTENT: {
        id: LevelDbTable.BLOCK_CONTENT,
        key: uint8array(),
        cborEncoding: true,
        value: BlockContentSchema,
    },
    BLOCK_MODIFIED_ACCOUNTS: {
        id: LevelDbTable.BLOCK_MODIFIED_ACCOUNTS,
        key: uint8array(),
        cborEncoding: true,
        value: BlockModifiedAccountsSchema,
    },
    MICROBLOCK_VB_INFORMATION: {
        id: LevelDbTable.MICROBLOCK_VB_INFORMATION,
        key: uint8array(),
        cborEncoding: true,
        value: MicroblockInformationSchema,
    },
    MICROBLOCK_STORAGE: {
        id: LevelDbTable.MICROBLOCK_STORAGE,
        key: uint8array(),
        cborEncoding: true,
        value: MicroblockStorageSchema,
    },
    VIRTUAL_BLOCKCHAIN_STATE: {
        id: LevelDbTable.VIRTUAL_BLOCKCHAIN_STATE,
        key: uint8array(),
        cborEncoding: true,
        value: VirtualBlockchainStateSchema,
    },
    ACCOUNT_STATE: {
        id: LevelDbTable.ACCOUNT_STATE,
        key: uint8array(),
        cborEncoding: true,
        value: AccountStateSchema,
    },
    ACCOUNT_HISTORY: {
        id: LevelDbTable.ACCOUNT_HISTORY,
        key: uint8array(),
        cborEncoding: true,
        value: AccountHistoryEntrySchema,
    },
    ACCOUNT_BY_PUBLIC_KEY: {
        id: LevelDbTable.ACCOUNT_BY_PUBLIC_KEY,
        key: uint8array(),
        cborEncoding: false,
    },
    ACCOUNTS_WITH_VESTING_LOCKS: {
        id: LevelDbTable.ACCOUNTS_WITH_VESTING_LOCKS,
        key: uint8array(),
        cborEncoding: false,
    },
    ACCOUNTS_WITH_STAKING_LOCKS: {
        id: LevelDbTable.ACCOUNTS_WITH_STAKING_LOCKS,
        key: uint8array(),
        cborEncoding: false,
    },
    ESCROWS: {
        id: LevelDbTable.ESCROWS,
        key: uint8array(),
        cborEncoding: true,
        value: EscrowsSchema,
    },
    VALIDATOR_SET: {
        id: LevelDbTable.VALIDATOR_SET,
        key: uint8array(),
        cborEncoding: true,
        value: ValidatorSetSchema,
    },
    MERKLE_NODE: {
        id: LevelDbTable.MERKLE_NODE,
        key: uint8array(),
        cborEncoding: false,
    },
    GENESIS_SEED: {
        id: LevelDbTable.GENESIS_SEED,
        key: uint8array(),
        cborEncoding: false,
    },
    VALIDATOR_INDEX: {
        id: LevelDbTable.VALIDATOR_INDEX,
        key: uint8array(),
        cborEncoding: false,
    },
    COMET_KEY_INDEX: {
        id: LevelDbTable.COMET_KEY_INDEX,
        key: uint8array(),
        cborEncoding: false,
    },
} as const;
