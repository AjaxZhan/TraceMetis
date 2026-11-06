/** JSON-compatible values at serialization and plugin configuration boundaries. */
export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** Draft wire format. Version independently from npm packages and analysis revisions. */
export type SchemaVersion = '0.1';

export interface SourceRef {
  readonly uri: string;
  /** Source-specific stable locator, such as an event UUID or byte range. */
  readonly locator: string;
  readonly contentHash?: string;
}

export interface Evidence {
  readonly source: SourceRef;
  readonly eventId?: string;
  readonly quote?: string;
}

export interface Claim {
  readonly text: string;
  readonly basis: 'observed' | 'reported' | 'inferred';
  readonly evidence: readonly Evidence[];
}

export interface ArtifactRef {
  readonly uri: string;
  readonly mediaType: string;
  readonly contentHash: string;
}
