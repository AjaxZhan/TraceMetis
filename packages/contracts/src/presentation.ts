import type { Claim, Evidence, SchemaVersion } from './common.js';
import type { NodeRef } from './goals.js';

export interface VersionPresentation {
  readonly version: number;
  readonly title: string;
  /** What this version adds, short enough for one line. */
  readonly line: Claim;
}

export interface DetailField {
  readonly label: string;
  readonly value: Claim;
}

export type DetailBlock =
  | { readonly kind: 'text'; readonly claim: Claim }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly Claim[] }
  | { readonly kind: 'fields'; readonly fields: readonly DetailField[] }
  | {
      readonly kind: 'table';
      readonly columns: readonly string[];
      readonly rows: readonly (readonly string[])[];
      readonly evidence: readonly Evidence[];
    }
  /** `evidence.quote` holds the original text; `translation` is optional reader-language text. */
  | { readonly kind: 'quote'; readonly evidence: Evidence; readonly translation?: string };

export interface DetailSection {
  readonly heading: string;
  readonly note?: string;
  readonly blocks: readonly DetailBlock[];
}

export interface NodePresentation {
  readonly target: NodeRef;
  readonly title: string;
  readonly summary?: Claim;
  /** One entry per semantic version of the target goal, in order. */
  readonly versions: readonly VersionPresentation[];
  readonly sections: readonly DetailSection[];
}

/** Rendering and localization do not mutate the referenced goal snapshot. */
export interface Presentation {
  readonly schemaVersion: SchemaVersion;
  readonly runId: string;
  readonly sessionId: string;
  readonly snapshotRevision: number;
  readonly locale: string;
  readonly nodes: readonly NodePresentation[];
}
