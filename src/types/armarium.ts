export type DrawerId = string;

export interface DrawerDefinition {
  id: DrawerId;
  code: string;
  label: string;
  subtitle?: string;
  position?: number;
}

export interface CabinetFolder {
  id: string;
  drawerId: DrawerId;
  parentFolderId: string | null;
  name: string;
  updatedAt: string;
}

export type BlockKind = 'field' | 'text' | 'file';

export interface ItemBlock {
  id: string;
  kind: BlockKind;
  label: string;
  value: string;
  secret?: boolean;
  fileMeta?: string;
  fileUrl?: string;
  publicId?: string;
  resourceType?: 'image' | 'video' | 'raw';
  mimeType?: string;
  /** Phase 4 encrypted attachment metadata (stored strictly inside encrypted items.blocks_enc) */
  encryptedFile?: boolean;
  blobId?: string;
  fileKey?: string;
  fileIv?: string;
  fileSizeBytes?: number;
  cipherSizeBytes?: number;
  /** Legacy field if an older record referenced Supabase Storage */
  storagePath?: string;
}

export interface VaultKdfParams {
  m: number;
  t: number;
  p: number;
}

export interface VaultMetadata {
  userId: string;
  vaultVersion: number;
  kdfAlg: 'argon2id';
  kdfParams: VaultKdfParams;
  kdfSalt: string;
  wrappedDek: string;
  wrapIv: string;
  recoveryWrappedDek: string | null;
  recoveryWrapIv: string | null;
}

export interface LockedDraftPayload {
  draftId: string;
  ciphertext: string;
  iv: string;
}

export interface MigrationCounts {
  v0Count: number;
  v1Count: number;
  v2Count: number;
}

export interface CabinetItem {
  id: string;
  drawerId: DrawerId;
  folderId: string | null;
  title: string;
  blocks: ItemBlock[];
  blockCount: number;
  encryptionVersion: 0 | 1 | 2;
  blocksLoaded?: boolean;
  updatedAt: string;
}

export interface ExplorerClipboard {
  mode: 'cut' | 'copy';
  kind: 'folder' | 'item';
  id: string;
  label: string;
}
