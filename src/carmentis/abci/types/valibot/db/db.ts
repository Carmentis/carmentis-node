import * as v from 'valibot';
import { ApplicationStateHashesSchema } from "../ApplicationStateHashes";

export function uint8array() {
    return v.instance(Uint8Array<ArrayBuffer | ArrayBufferLike>)
}

// (0x00) CHAIN_INFORMATION - ChainInformation
export const ChainInformationSchema = v.object({
    height: v.number(),
    lastBlockTimestamp: v.number(),
    microblockCount: v.number(),
    objectCounts: v.array(v.number()),
    protocolVirtualBlockchainId: uint8array(),
});
export type ChainInformation = v.InferOutput<typeof ChainInformationSchema>;

// (0x01) DATA_FILE - DataFile
export const DataFileSchema = v.object({
    fileSize: v.number(),
    microblockCount: v.number(),
});
export type DataFile = v.InferOutput<typeof DataFileSchema>;

// (0x02) VB_RADIX - VbRadix
// not CBOR-encoded
export const VbRadixSchema = v.object({});
export type VbRadix = v.InferOutput<typeof VbRadixSchema>;

// (0x03) TOKEN_RADIX - TokenRadix
// not CBOR-encoded
export const TokenRadixSchema = v.object({});
export type TokenRadix = v.InferOutput<typeof TokenRadixSchema>;

// (0x04) BLOCK_INFORMATION - BlockInformation
export const BlockInformationSchema = v.object({
    hash: uint8array(),
    timestamp: v.pipe(v.number(), v.integer(), v.minValue(0)),
    proposerAddress: uint8array(),
    applicationStateHashes: ApplicationStateHashesSchema,
    size: v.pipe(v.number(), v.integer(), v.minValue(0)),
    microblockCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
})
export type BlockInformation = v.InferOutput<typeof BlockInformationSchema>;

// (0x05) BLOCK_CONTENT - BlockContent
export const BlockContentSchema = v.object({
    microblocks: v.array(v.object({
        hash: uint8array(),
        vbId: uint8array(),
        vbType: v.number(),
        height: v.number(),
        size: v.number(),
        sectionCount: v.number(),
    })),
});
export type BlockContent = v.InferOutput<typeof BlockContentSchema>;

// (0x06) BLOCK_MODIFIED_ACCOUNTS - BlockModifiedAccounts
export const BlockModifiedAccountsSchema = v.object({
    modifiedAccounts: v.array(uint8array()),
});
export type BlockModifiedAccounts = v.InferOutput<typeof BlockModifiedAccountsSchema>;

// (0x07) MICROBLOCK_VB_INFORMATION
// encoded with MicroblockInformationSchema from core

// (0x08) MICROBLOCK_STORAGE - MicroblockStorage
export const MicroblockStorageSchema = v.object({
    fileIdentifier: v.number(),
    offset: v.number(),
    size: v.number(),
});
export type MicroblockStorage = v.InferOutput<typeof MicroblockStorageSchema>;

// (0x09) VIRTUAL_BLOCKCHAIN_STATE
// encoded with VirtualBlockchainStateSchema from core

// (0x0a) ACCOUNT_STATE
// encoded with AccountStateSchema from core

// (0x0b) ACCOUNT_HISTORY
// encoded with AccountHistoryEntrySchema from core

// (0x0c) ACCOUNT_BY_PUBLIC_KEY - AccountByPublicKey
export const AccountByPublicKeySchema = v.object({
    accountHash: uint8array(),
});
export type AccountByPublicKey = v.InferOutput<typeof AccountByPublicKeySchema>;

// (0x0d) ACCOUNTS_WITH_VESTING_LOCKS - AccountsWithVestingLocks
// not CBOR-encoded
export const AccountsWithVestingLocksSchema = v.object({});
export type AccountsWithVestingLocks = v.InferOutput<typeof AccountsWithVestingLocksSchema>;

// (0x0e) ACCOUNTS_WITH_STAKING_LOCKS - AccountsWithStakingLocks
// not CBOR-encoded
export const AccountsWithStakingLocksSchema = v.object({});
export type AccountsWithStakingLocks = v.InferOutput<typeof AccountsWithStakingLocksSchema>;

// (0x0f) ESCROWS - Escrows
export const EscrowsSchema = v.object({
    payerAccount: uint8array(),
    payeeAccount: uint8array(),
    agentAccount: uint8array(),
});
export type Escrows = v.InferOutput<typeof EscrowsSchema>;

// (0x10) VALIDATOR_SET - ValidatorSet
// key: address
export const ValidatorSetSchema = v.object({
    validatorNodeHash: uint8array(),
    publicKeyType: v.string(),
    publicKeyBytes: uint8array(),
    votingPower: v.number(),
});
export type ValidatorSet = v.InferOutput<typeof ValidatorSetSchema>;

// (0x11) MERKLE_NODE - MerkleNode
// not CBOR-encoded
export const MerkleNodeSchema = v.object({});
export type MerkleNode = v.InferOutput<typeof MerkleNodeSchema>;

// (0x12) GENESIS_SEED - GenesisSeed
// not CBOR-encoded
export const GenesisSeedSchema = uint8array();
export type GenesisSeed = v.InferOutput<typeof GenesisSeedSchema>;

// (0x13) VALIDATOR_INDEX - ValidatorIndex
// not CBOR-encoded
export const ValidatorIndexSchema = v.object({});
export type ValidatorIndex = v.InferOutput<typeof ValidatorIndexSchema>;

// (0x14) COMET_KEY_INDEX - CometKeyIndex
// not CBOR-encoded
export const CometKeyIndexSchema = uint8array();
export type CometKeyIndex = v.InferOutput<typeof CometKeyIndexSchema>;
