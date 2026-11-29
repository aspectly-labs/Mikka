export declare const repository: string
export declare const officialCheckout: string | null
export declare const officialCore: string | null
export declare const needsOfficialUi: false | string
export declare const CORE_LAYER_FALLBACKS: Record<string, string[]>
export declare function followLayerShim(candidate: string, checkoutRoot?: string | null, coreRoot?: string | null): string
export declare function resolveOfficialUiFile(candidates: string | readonly string[], checkoutRoot?: string | null): string | null
export declare function uiPath(file: string): string
export declare function uiExists(file: string): boolean
export declare function isOfficialUiPath(file: string): boolean
export declare function unverifiable(file: string): boolean
export declare function readUi(file: string): string
export declare function officialCoreFiles(): string[]
