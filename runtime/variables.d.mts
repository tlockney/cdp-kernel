export const DEFAULT_PAGE: number;
export const MAX_PAGE: number;
export const MAX_SCAN: number;

export type CollectionKind =
  | "primitive"
  | "array"
  | "typedarray"
  | "map"
  | "set"
  | "object"
  | "table"
  | "function"
  | "date"
  | "regexp"
  | "map-entry";

export type EntryKind =
  | "index"
  | "property"
  | "map-entry"
  | "map-entry-object-key"
  | "column"
  | "getter";

export interface VariableDescription {
  value: string;
  type: string;
  collectionKind: CollectionKind;
  expandable: boolean;
  indexedVariables?: number;
  namedVariables?: number;
}

export interface VariableItem extends VariableDescription {
  name: string;
  entryKind: EntryKind;
  evaluateName?: string;
  refIndex?: number;
}

export interface SliceOptions {
  filter?: "indexed" | "named";
  start?: number;
  count?: number;
  query?: string;
  sortBy?: "natural" | "key" | "value";
  sortDir?: "asc" | "desc";
  evaluateName?: string;
  maxScan?: number;
}

export interface SliceMeta {
  total: number;
  totalMatched: number;
  truncated: boolean;
  items: VariableItem[];
}

export function configureVariableInspector(options?: {
  isProxy?: (value: unknown) => boolean;
  isNativeError?: (value: unknown) => boolean;
}): void;
export function previewValue(value: unknown, depth?: number): string;
export function describeVariable(value: unknown): VariableDescription;
export function sliceVariable(container: unknown, options?: SliceOptions): { meta: SliceMeta; refs: unknown[] };
export function sliceVariableForCdp(container: unknown, options?: SliceOptions): { metaJson: string; refs: unknown[] };
export function describeVariableForCdp(value: unknown): string;
export function isProxyValue(value: unknown): boolean;
export type ResolvedInspectPath =
  | { found: true; value: unknown }
  | { found: false; reason: "invalid" | "missing" | "accessor" | "proxy"; name?: string };
export function resolveInspectPath(expr: string, root?: unknown): ResolvedInspectPath;
