export declare type DocParseErrorCode = 'UNSUPPORTED' | 'PARSE_FAILED' | 'EMPTY_TEXT' | 'FILE_TOO_LARGE';
export declare const PARSE_CODES: readonly DocParseErrorCode[];
export interface ParseDocumentOptions {
    /** Parser-level size limit in bytes (falls back to OPENLEX_MAX_FILE_MB, then 100 MB). */
    maxBytes?: number;
}
export declare function parseDocument(filepath: string, opts?: ParseDocumentOptions): Promise<string>;
//# sourceMappingURL=docParser.d.ts.map
