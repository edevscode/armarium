import { argon2id } from 'hash-wasm';
import type { CabinetItem, ItemBlock, LockedDraftPayload, VaultKdfParams, VaultMetadata } from '../types/armarium';

export const MIN_VAULT_PASSPHRASE_LENGTH = 12;
// Plaintext cap leaves headroom for the 16-byte AES-GCM tag inside Cloudinary Free's 10 MiB raw cap.
export const MAX_ATTACHMENT_CIPHERTEXT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENT_PLAINTEXT_BYTES = MAX_ATTACHMENT_CIPHERTEXT_BYTES - 64;

export const DEFAULT_KDF_PARAMS: VaultKdfParams = {
  m: 65536, // 64 MiB memory-hard cost
  t: 3, // 3 iterations
  p: 1, // 1 lane
};

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CROCKFORD_MAP: Record<string, number> = (() => {
  const map: Record<string, number> = {};
  for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
    map[CROCKFORD_ALPHABET[i]] = i;
  }
  map['I'] = 1;
  map['L'] = 1;
  map['O'] = 0;
  return map;
})();

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Unwrapped 256-bit DEK lives in module-private memory as a non-extractable CryptoKey.
// Never persisted to localStorage, sessionStorage, or React state.
// Only when a user explicitly enables "Keep unlocked on this device" is the non-extractable
// CryptoKey handle stored in browser IndexedDB with an enforced inactivity expiry.
let activeDek: CryptoKey | null = null;
let activeVaultUserId: string | null = null;

const DEVICE_VAULT_DB_NAME = 'armarium-device-vault';
const DEVICE_VAULT_STORE = 'keys';
const DEVICE_VAULT_DB_VERSION = 1;

interface PersistedDeviceKeyRecord {
  userId: string;
  dek: CryptoKey;
  vaultFingerprint: string;
  lastActiveAt: number;
  expiresAt: number;
}

export function getVaultFingerprint(metadata: VaultMetadata): string {
  return `${metadata.wrappedDek}:${metadata.wrapIv}`;
}

export function isDeviceKeyStorageSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openDeviceVaultDb(): Promise<IDBDatabase | null> {
  if (!isDeviceKeyStorageSupported()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DEVICE_VAULT_DB_NAME, DEVICE_VAULT_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DEVICE_VAULT_STORE)) {
          db.createObjectStore(DEVICE_VAULT_STORE, { keyPath: 'userId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGetDeviceKey(userId: string): Promise<PersistedDeviceKeyRecord | null> {
  const db = await openDeviceVaultDb();
  if (!db) return null;
  try {
    return await new Promise<PersistedDeviceKeyRecord | null>((resolve) => {
      const tx = db.transaction(DEVICE_VAULT_STORE, 'readonly');
      const store = tx.objectStore(DEVICE_VAULT_STORE);
      const req = store.get(userId);
      req.onsuccess = () => resolve((req.result as PersistedDeviceKeyRecord | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

async function idbPutDeviceKey(record: PersistedDeviceKeyRecord): Promise<boolean> {
  const db = await openDeviceVaultDb();
  if (!db) return false;
  try {
    return await new Promise<boolean>((resolve) => {
      const tx = db.transaction(DEVICE_VAULT_STORE, 'readwrite');
      const store = tx.objectStore(DEVICE_VAULT_STORE);
      store.put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  } finally {
    db.close();
  }
}

export async function clearPersistedDeviceVault(userId?: string): Promise<void> {
  const db = await openDeviceVaultDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(DEVICE_VAULT_STORE, 'readwrite');
      const store = tx.objectStore(DEVICE_VAULT_STORE);
      if (userId) {
        store.delete(userId);
      } else {
        store.clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Best-effort cleanup
  } finally {
    db.close();
  }
}

/**
 * Persists the active non-extractable runtime DEK handle to browser IndexedDB
 * for opt-in Trusted Device mode, bound to userId + vaultFingerprint + inactivity expiry.
 */
export async function persistActiveDekToDevice(
  userId: string,
  metadata: VaultMetadata,
  inactivityTimeoutMs: number
): Promise<boolean> {
  if (!activeDek || activeVaultUserId !== userId || activeDek.extractable) {
    return false;
  }
  const now = Date.now();
  return idbPutDeviceKey({
    userId,
    dek: activeDek,
    vaultFingerprint: getVaultFingerprint(metadata),
    lastActiveAt: now,
    expiresAt: now + inactivityTimeoutMs,
  });
}

/**
 * Slides the persisted device key's inactivity expiry while the user is actively using Armarium.
 */
export async function touchDeviceVaultActivity(
  userId: string,
  metadata: VaultMetadata,
  inactivityTimeoutMs: number
): Promise<void> {
  if (!activeDek || activeVaultUserId !== userId) return;
  const existing = await idbGetDeviceKey(userId);
  if (!existing) return;
  const now = Date.now();
  await idbPutDeviceKey({
    ...existing,
    dek: activeDek,
    vaultFingerprint: getVaultFingerprint(metadata),
    lastActiveAt: now,
    expiresAt: now + inactivityTimeoutMs,
  });
}

/**
 * Attempts to restore a previously persisted non-extractable DEK from IndexedDB
 * on page load. Validates userId, CryptoKey non-extractability, vault fingerprint,
 * and inactivity expiry; deletes invalid or expired records immediately.
 */
export async function tryRestoreVaultFromDevice(
  userId: string,
  metadata: VaultMetadata,
  inactivityTimeoutMs: number
): Promise<{ restored: boolean; expired: boolean }> {
  const record = await idbGetDeviceKey(userId);
  if (!record) {
    return { restored: false, expired: false };
  }

  const now = Date.now();
  const expectedFingerprint = getVaultFingerprint(metadata);
  const keyValid =
    record.userId === userId &&
    record.vaultFingerprint === expectedFingerprint &&
    typeof CryptoKey !== 'undefined' &&
    record.dek instanceof CryptoKey &&
    record.dek.extractable === false &&
    record.dek.type === 'secret' &&
    record.dek.algorithm.name === 'AES-GCM';

  if (!keyValid) {
    await clearPersistedDeviceVault(userId);
    return { restored: false, expired: false };
  }

  const isExpired =
    !Number.isFinite(record.expiresAt) ||
    !Number.isFinite(record.lastActiveAt) ||
    now > record.expiresAt ||
    now - record.lastActiveAt > inactivityTimeoutMs;

  if (isExpired) {
    await clearPersistedDeviceVault(userId);
    return { restored: false, expired: true };
  }

  activeDek = record.dek;
  activeVaultUserId = userId;

  // Slide inactivity window on successful visit
  await idbPutDeviceKey({
    ...record,
    lastActiveAt: now,
    expiresAt: now + inactivityTimeoutMs,
  });

  return { restored: true, expired: false };
}

export async function hasPersistedDeviceVault(userId: string): Promise<boolean> {
  const record = await idbGetDeviceKey(userId);
  return record !== null && record.expiresAt > Date.now();
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(length));
  crypto.getRandomValues(buf);
  return buf;
}

function toConcreteBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
  copy.set(input);
  return copy;
}

function encodeAad(label: string): Uint8Array<ArrayBuffer> {
  return toConcreteBytes(encoder.encode(label));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64.trim());
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeRecoveryKey(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let raw = '';

  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      raw += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    raw += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
  }

  return raw.match(/.{1,4}/g)?.join('-') ?? raw;
}

export function decodeRecoveryKey(formatted: string): Uint8Array<ArrayBuffer> {
  const cleaned = formatted.toUpperCase().replace(/[\s-]+/g, '');
  if (cleaned.length !== 52) {
    throw new Error('Recovery key format is invalid.');
  }

  let bits = 0;
  let value = 0;
  const out = new Uint8Array(new ArrayBuffer(32));
  let outIdx = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const digit = CROCKFORD_MAP[ch];
    if (digit === undefined) {
      throw new Error('Recovery key contains invalid characters.');
    }
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      if (outIdx >= 32) {
        throw new Error('Recovery key length is invalid.');
      }
      out[outIdx++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }

  if (outIdx !== 32 || (bits > 0 && (value & ((1 << bits) - 1)) !== 0)) {
    throw new Error('Recovery key is invalid.');
  }
  return out;
}

function assertValidKdfParams(params: VaultKdfParams): VaultKdfParams {
  const m = Number(params.m);
  const t = Number(params.t);
  const p = Number(params.p);
  if (
    !Number.isInteger(m) ||
    m < 16384 ||
    m > 262144 ||
    !Number.isInteger(t) ||
    t < 1 ||
    t > 16 ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > 4
  ) {
    throw new Error('Unsupported vault key derivation parameters.');
  }
  return { m, t, p };
}

async function deriveKek(
  passphrase: string,
  salt: Uint8Array,
  params: VaultKdfParams
): Promise<CryptoKey> {
  if (salt.byteLength < 16) {
    throw new Error('Vault key derivation salt is invalid.');
  }
  const safe = assertValidKdfParams(params);
  const derived = await argon2id({
    password: passphrase,
    salt,
    memorySize: safe.m,
    iterations: safe.t,
    parallelism: safe.p,
    hashLength: 32,
    outputType: 'binary',
  });

  const concrete = toConcreteBytes(derived);
  derived.fill(0);
  try {
    return await crypto.subtle.importKey(
      'raw',
      concrete,
      { name: 'AES-GCM', length: 256 },
      false,
      ['wrapKey', 'unwrapKey']
    );
  } finally {
    concrete.fill(0);
  }
}

async function importRawWrappingKey(rawBytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey(
      'raw',
      rawBytes,
      { name: 'AES-GCM', length: 256 },
      false,
      ['wrapKey', 'unwrapKey']
    );
  } finally {
    rawBytes.fill(0);
  }
}

function getActiveDek(userId: string): CryptoKey {
  if (!activeDek || activeVaultUserId !== userId) {
    throw new Error('Vault is locked.');
  }
  return activeDek;
}

export function isVaultUnlockedFor(userId: string): boolean {
  return activeDek !== null && activeVaultUserId === userId;
}

export function clearVaultKey(): void {
  activeDek = null;
  activeVaultUserId = null;
}

/**
 * Creates a brand-new per-user zero-knowledge vault:
 *   1. Generates random 16-byte Argon2id salt & derives 256-bit KEK
 *   2. Generates random 256-bit AES-GCM DEK (extractable ONLY during setup wrap)
 *   3. Wraps DEK with KEK (wrappedDek) and with a random 256-bit Recovery Key (recoveryWrappedDek)
 *   4. Self-verifies by unwrapping wrappedDek into a non-extractable runtime CryptoKey
 * Returns metadata safe to store in Supabase + one-time Recovery Key (never sent to server).
 */
export async function createNewVaultMaterials(
  userId: string,
  passphrase: string
): Promise<{ metadata: VaultMetadata; recoveryKey: string }> {
  if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
    throw new Error(`Vault passphrase must be at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`);
  }

  const salt = randomBytes(16);
  const kek = await deriveKek(passphrase, salt, DEFAULT_KDF_PARAMS);

  const setupDek = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );

  const wrapIv = randomBytes(12);
  const wrappedDekBuf = await crypto.subtle.wrapKey('raw', setupDek, kek, {
    name: 'AES-GCM',
    iv: wrapIv,
    additionalData: encodeAad(`armarium:vault-dek:v1:${userId}`),
  });

  const rawRecovery = randomBytes(32);
  const recoveryKey = encodeRecoveryKey(rawRecovery);
  const recoveryWrapKey = await importRawWrappingKey(rawRecovery); // zeroes rawRecovery

  const recoveryWrapIv = randomBytes(12);
  const recoveryWrappedDekBuf = await crypto.subtle.wrapKey('raw', setupDek, recoveryWrapKey, {
    name: 'AES-GCM',
    iv: recoveryWrapIv,
    additionalData: encodeAad(`armarium:vault-recovery:v1:${userId}`),
  });

  // Immediately unwrap back as non-extractable runtime DEK (self-verifies wrap integrity)
  const runtimeDek = await crypto.subtle.unwrapKey(
    'raw',
    wrappedDekBuf,
    kek,
    {
      name: 'AES-GCM',
      iv: wrapIv,
      additionalData: encodeAad(`armarium:vault-dek:v1:${userId}`),
    },
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  activeDek = runtimeDek;
  activeVaultUserId = userId;

  return {
    metadata: {
      userId,
      vaultVersion: 1,
      kdfAlg: 'argon2id',
      kdfParams: { ...DEFAULT_KDF_PARAMS },
      kdfSalt: bytesToBase64(salt),
      wrappedDek: bytesToBase64(new Uint8Array(wrappedDekBuf)),
      wrapIv: bytesToBase64(wrapIv),
      recoveryWrappedDek: bytesToBase64(new Uint8Array(recoveryWrappedDekBuf)),
      recoveryWrapIv: bytesToBase64(recoveryWrapIv),
    },
    recoveryKey,
  };
}

/**
 * Unlocks the user's vault by deriving KEK with Argon2id and unwrapping the
 * non-extractable 256-bit DEK into module-private memory.
 */
export async function unlockVaultWithPassphrase(
  userId: string,
  passphrase: string,
  metadata: VaultMetadata
): Promise<void> {
  if (metadata.kdfAlg !== 'argon2id') {
    throw new Error('Unsupported vault key derivation algorithm.');
  }

  const salt = base64ToBytes(metadata.kdfSalt);
  const wrappedDek = base64ToBytes(metadata.wrappedDek);
  const wrapIv = base64ToBytes(metadata.wrapIv);
  if (wrapIv.byteLength !== 12 || wrappedDek.byteLength <= 16) {
    throw new Error('Vault key metadata is invalid.');
  }
  const kek = await deriveKek(passphrase, salt, metadata.kdfParams);

  try {
    const runtimeDek = await crypto.subtle.unwrapKey(
      'raw',
      wrappedDek,
      kek,
      {
        name: 'AES-GCM',
        iv: wrapIv,
        additionalData: encodeAad(`armarium:vault-dek:v1:${userId}`),
      },
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    activeDek = runtimeDek;
    activeVaultUserId = userId;
  } catch {
    throw new Error('Incorrect vault passphrase.');
  }
}

/**
 * Recovers vault access using the offline 256-bit Recovery Key, re-wrapping
 * the existing DEK under a brand-new Vault Passphrase and fresh salt/IV
 * without needing to re-encrypt any items.
 */
export async function recoverVaultWithRecoveryKey(
  userId: string,
  recoveryKeyInput: string,
  newPassphrase: string,
  metadata: VaultMetadata
): Promise<{
  kdfSalt: string;
  kdfParams: VaultKdfParams;
  wrappedDek: string;
  wrapIv: string;
}> {
  if (newPassphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
    throw new Error(`New vault passphrase must be at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`);
  }
  if (!metadata.recoveryWrappedDek || !metadata.recoveryWrapIv) {
    throw new Error('No recovery key is configured for this vault.');
  }

  const rawRecovery = decodeRecoveryKey(recoveryKeyInput);
  const recoveryWrapKey = await importRawWrappingKey(rawRecovery); // zeroes rawRecovery
  const recoveryWrappedBytes = base64ToBytes(metadata.recoveryWrappedDek);
  const recoveryWrapIv = base64ToBytes(metadata.recoveryWrapIv);
  if (recoveryWrapIv.byteLength !== 12 || recoveryWrappedBytes.byteLength <= 16) {
    throw new Error('Vault recovery metadata is invalid.');
  }

  let recoveredDek: CryptoKey;
  try {
    recoveredDek = await crypto.subtle.unwrapKey(
      'raw',
      recoveryWrappedBytes,
      recoveryWrapKey,
      {
        name: 'AES-GCM',
        iv: recoveryWrapIv,
        additionalData: encodeAad(`armarium:vault-recovery:v1:${userId}`),
      },
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );
  } catch {
    throw new Error('Invalid recovery key.');
  }

  const newSalt = randomBytes(16);
  const newKek = await deriveKek(newPassphrase, newSalt, DEFAULT_KDF_PARAMS);
  const newWrapIv = randomBytes(12);
  const newWrappedDekBuf = await crypto.subtle.wrapKey('raw', recoveredDek, newKek, {
    name: 'AES-GCM',
    iv: newWrapIv,
    additionalData: encodeAad(`armarium:vault-dek:v1:${userId}`),
  });

  // Unwrap as non-extractable runtime DEK
  const runtimeDek = await crypto.subtle.unwrapKey(
    'raw',
    newWrappedDekBuf,
    newKek,
    {
      name: 'AES-GCM',
      iv: newWrapIv,
      additionalData: encodeAad(`armarium:vault-dek:v1:${userId}`),
    },
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  activeDek = runtimeDek;
  activeVaultUserId = userId;

  return {
    kdfSalt: bytesToBase64(newSalt),
    kdfParams: { ...DEFAULT_KDF_PARAMS },
    wrappedDek: bytesToBase64(new Uint8Array(newWrappedDekBuf)),
    wrapIv: bytesToBase64(newWrapIv),
  };
}

/**
 * Encrypts an item's blocks array (including empty []) using AES-256-GCM with
 * a fresh 12-byte random IV and AAD binding userId + itemId.
 */
export async function encryptItemBlocks(
  userId: string,
  itemId: string,
  blocks: ItemBlock[]
): Promise<{ blocksEnc: string; blocksIv: string }> {
  const dek = getActiveDek(userId);
  const iv = randomBytes(12);
  const plaintext = toConcreteBytes(encoder.encode(JSON.stringify(blocks)));

  try {
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encodeAad(`armarium:item-blocks:v1:${userId}:${itemId}`),
      },
      dek,
      plaintext
    );
    return {
      blocksEnc: bytesToBase64(new Uint8Array(ciphertext)),
      blocksIv: bytesToBase64(iv),
    };
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Decrypts an item's encrypted blocks payload using the in-memory DEK and AAD.
 */
export async function decryptItemBlocks(
  userId: string,
  itemId: string,
  blocksEnc: string,
  blocksIv: string
): Promise<ItemBlock[]> {
  const dek = getActiveDek(userId);
  const iv = base64ToBytes(blocksIv);
  if (iv.byteLength !== 12) {
    throw new Error('Encrypted item IV is invalid.');
  }
  const ciphertext = base64ToBytes(blocksEnc);

  const plainBuf = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encodeAad(`armarium:item-blocks:v1:${userId}:${itemId}`),
    },
    dek,
    ciphertext
  );

  const plainBytes = new Uint8Array(plainBuf);
  try {
    const parsed: unknown = JSON.parse(decoder.decode(plainBytes));
    if (!Array.isArray(parsed)) {
      throw new Error('Decrypted item payload is malformed.');
    }
    return parsed as ItemBlock[];
  } finally {
    plainBytes.fill(0);
  }
}

/**
 * Encrypts an unsaved draft in volatile tab memory right before idle/manual vault lock.
 * Protects against normal idle/manual lock without writing plaintext to disk/storage;
 * does NOT survive browser crashes, power loss, or tab termination.
 */
export async function encryptLockedDraft(
  userId: string,
  draft: CabinetItem
): Promise<LockedDraftPayload> {
  const dek = getActiveDek(userId);
  const iv = randomBytes(12);
  const plaintext = toConcreteBytes(encoder.encode(JSON.stringify(draft)));

  try {
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: encodeAad(`armarium:locked-draft:v1:${userId}:${draft.id}`),
      },
      dek,
      plaintext
    );
    return {
      draftId: draft.id,
      ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
      iv: bytesToBase64(iv),
    };
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Restores an in-memory encrypted draft after the user unlocks the vault in the same tab.
 */
export async function decryptLockedDraft(
  userId: string,
  locked: LockedDraftPayload
): Promise<CabinetItem> {
  const dek = getActiveDek(userId);
  const iv = base64ToBytes(locked.iv);
  if (iv.byteLength !== 12) {
    throw new Error('Encrypted draft IV is invalid.');
  }
  const ciphertext = base64ToBytes(locked.ciphertext);

  const plainBuf = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encodeAad(`armarium:locked-draft:v1:${userId}:${locked.draftId}`),
    },
    dek,
    ciphertext
  );

  const plainBytes = new Uint8Array(plainBuf);
  try {
    return JSON.parse(decoder.decode(plainBytes)) as CabinetItem;
  } finally {
    plainBytes.fill(0);
  }
}

/**
 * Encrypts a file payload client-side using a fresh random 256-bit FEK (AES-256-GCM)
 * and fresh 12-byte IV, bound via AAD to (userId, blobId).
 * The returned fileKey and fileIv are stored exclusively inside items.blocks_enc.
 */
export async function encryptAttachmentBytes(
  userId: string,
  blobId: string,
  plaintext: ArrayBuffer
): Promise<{
  ciphertext: Uint8Array<ArrayBuffer>;
  fileKey: string;
  fileIv: string;
}> {
  // Require an unlocked vault session for this user before creating attachment keys
  getActiveDek(userId);

  if (plaintext.byteLength === 0) {
    throw new Error('Empty files cannot be uploaded.');
  }
  if (plaintext.byteLength > MAX_ATTACHMENT_PLAINTEXT_BYTES) {
    throw new Error('File exceeds the 10 MB maximum attachment size.');
  }

  const rawFek = randomBytes(32);
  const fileKey = bytesToBase64(rawFek);
  let fek: CryptoKey;
  try {
    fek = await crypto.subtle.importKey(
      'raw',
      rawFek,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
  } finally {
    rawFek.fill(0);
  }

  const iv = randomBytes(12);
  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encodeAad(`armarium:blob:v1:${userId}:${blobId}`),
    },
    fek,
    plaintext
  );

  return {
    ciphertext: new Uint8Array(cipherBuf),
    fileKey,
    fileIv: bytesToBase64(iv),
  };
}

/**
 * Decrypts a downloaded encrypted attachment blob in browser memory using
 * the per-file FEK, IV, and (userId, blobId) AAD from the decrypted ItemBlock.
 */
export async function decryptAttachmentBytes(
  userId: string,
  blobId: string,
  fileKeyB64: string,
  fileIvB64: string,
  ciphertext: ArrayBuffer
): Promise<Uint8Array<ArrayBuffer>> {
  // Require an unlocked vault session for this user
  getActiveDek(userId);

  const rawFek = base64ToBytes(fileKeyB64);
  if (rawFek.byteLength !== 32) {
    rawFek.fill(0);
    throw new Error('Attachment encryption key is invalid.');
  }

  let fek: CryptoKey;
  try {
    fek = await crypto.subtle.importKey(
      'raw',
      rawFek,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
  } finally {
    rawFek.fill(0);
  }

  const iv = base64ToBytes(fileIvB64);
  if (iv.byteLength !== 12) {
    throw new Error('Attachment encryption IV is invalid.');
  }

  const plainBuf = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encodeAad(`armarium:blob:v1:${userId}:${blobId}`),
    },
    fek,
    ciphertext
  );

  return new Uint8Array(plainBuf);
}
