export interface IStorage {
    readFullMicroblock(hash: Uint8Array): Promise<Uint8Array | undefined>;
    readSerializedMicroblockHeader(hash: Uint8Array): Promise<Uint8Array | undefined>;
    readSerializedMicroblockBody(hash: Uint8Array): Promise<Uint8Array | undefined>;
}
