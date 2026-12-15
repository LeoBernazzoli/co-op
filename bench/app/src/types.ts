export type DocumentKind = 'note' | 'spreadsheet' | 'presentation' | 'pdf';

export interface DocumentItem {
  id: string;
  title: string;
  kind: DocumentKind;
  owner: string;
  /** ISO 8601 timestamp of the last change. */
  updatedAt: string;
  sizeBytes: number;
  starred: boolean;
}

export type SortKey = 'title' | 'updatedAt' | 'sizeBytes';
export type SortDirection = 'asc' | 'desc';

export interface SortOrder {
  key: SortKey;
  direction: SortDirection;
}

export type Density = 'comfortable' | 'compact';

export interface Settings {
  /** Used as the owner of documents created in this browser. */
  displayName: string;
  density: Density;
  defaultSort: SortKey;
  showOwner: boolean;
}
