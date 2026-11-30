import { FileIdentifier } from "../storage/FileIdentifier";

export interface MicroblockStorageObject {
    fileIdentifier: FileIdentifier,
    offset: number,
    size: number,
}
