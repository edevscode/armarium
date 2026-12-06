import { supabase } from './supabase';
import {
  MAX_ATTACHMENT_CIPHERTEXT_BYTES,
  MAX_ATTACHMENT_PLAINTEXT_BYTES,
  decryptAttachmentBytes,
  encryptAttachmentBytes,
} from './vaultCrypto';
import type { ItemBlock } from '../types/armarium';

export interface CloudinaryUploadResult {
  fileName: string;
  fileMeta: string;
  fileUrl: string;
  publicId: string;
  resourceType: 'image' | 'video' | 'raw';
  mimeType: string;
  encryptedFile: true;
  blobId: string;
  fileKey: string;
  fileIv: string;
  fileSizeBytes: number;
  cipherSizeBytes: number;
}

interface EncryptedUploadApiResponse {
  blobId?: string;
  publicId?: string;
  fileUrl?: string;
  resourceType?: string;
  cipherBytes?: number;
  usedBytes?: number;
  quotaBytes?: number;
  error?: string;
}

function getCloudinaryApiBase(): string {
  const custom = import.meta.env.VITE_CLOUDINARY_API_BASE as string | undefined;
  if (custom && custom.trim()) {
    const normalized = custom.trim().replace(/\/+$/, '');
    if (import.meta.env.PROD) {
      try {
        const parsed = new URL(normalized);
        if (
          parsed.protocol === 'https:' &&
          parsed.hostname !== 'localhost' &&
          parsed.hostname !== '127.0.0.1'
        ) {
          return normalized;
        }
      } catch {
        // Fall back to production Supabase Edge Function below
      }
    } else {
      return normalized;
    }
  }
  if (import.meta.env.DEV) {
    return '/api/cloudinary';
  }
  const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.replace(/\/+$/, '');
  if (!supabaseUrl) {
    throw new Error('VITE_SUPABASE_URL is missing.');
  }
  return `${supabaseUrl}/functions/v1/cloudinary`;
}

async function getAuthHeaders(contentType?: string): Promise<Record<string, string>> {
  const { data, error } = await supabase.auth.getSession();
  let session = data.session;

  // Proactively refresh if the cached JWT is expired or expiring within 60 seconds
  if (
    !error &&
    session?.expires_at &&
    session.expires_at * 1000 <= Date.now() + 60_000
  ) {
    const refreshed = await supabase.auth.refreshSession();
    if (!refreshed.error && refreshed.data.session) {
      session = refreshed.data.session;
    }
  }

  if (error || !session?.access_token) {
    throw new Error('Your session expired. Sign in again to continue.');
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.access_token}`,
  };

  if (contentType) {
    headers['Content-Type'] = contentType;
  }

  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
  if (anonKey) {
    headers.apikey = anonKey;
  }

  return headers;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function isSafeCloudinaryCdnUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:' && parsed.hostname === 'res.cloudinary.com';
  } catch {
    return false;
  }
}

function sanitizeDecryptedBlobMime(mimeType: string | undefined, fileName: string): string {
  const mime = (mimeType ?? '').trim().toLowerCase();
  const name = fileName.toLowerCase();
  // Never assign executable/active web content MIME types to decrypted object URLs
  if (
    !mime ||
    mime.includes('svg') ||
    mime.includes('html') ||
    mime.includes('javascript') ||
    mime.includes('xml') ||
    /\.(svg|html?|xhtml|m?js|xml)$/i.test(name)
  ) {
    return 'application/octet-stream';
  }
  return mime;
}

function uploadBinaryWithProgress(
  url: string,
  headers: Record<string, string>,
  blob: Blob,
  onProgress?: (percent: number) => void
): Promise<EncryptedUploadApiResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);

    for (const [key, value] of Object.entries(headers)) {
      xhr.setRequestHeader(key, value);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        // Map upload phase across 10% -> 98% (0-10% is local AES-GCM encryption)
        const pct = Math.min(98, Math.max(10, Math.round(10 + (event.loaded / event.total) * 88)));
        onProgress(pct);
      }
    };

    xhr.onload = () => {
      let parsed: EncryptedUploadApiResponse = {};
      try {
        parsed = JSON.parse(xhr.responseText) as EncryptedUploadApiResponse;
      } catch {
        // Non-JSON response fallback
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(100);
        resolve(parsed);
      } else if (xhr.status === 404) {
        reject(
          new Error(
            'Encrypted upload endpoint not found. Restart your dev server or deploy the updated cloudinary Edge Function.'
          )
        );
      } else {
        reject(new Error(parsed.error || `Encrypted upload failed (HTTP ${xhr.status}).`));
      }
    };

    xhr.onerror = () => {
      reject(new Error('Network error while uploading encrypted file. Check your connection and try again.'));
    };

    xhr.onabort = () => {
      reject(new Error('Upload was cancelled.'));
    };

    xhr.send(blob);
  });
}

/**
 * Phase 4 Encrypted Upload (Model A):
 *   1. Validates plaintext size <= 10 MB (leaving headroom for the 16-byte GCM tag)
 *   2. Encrypts file locally in browser memory with a fresh 256-bit FEK + 12-byte IV
 *   3. Streams raw binary ciphertext to /upload with zero filename/folder/drawer metadata
 *   4. Server enforces atomic per-user 100 MB quota and stores armarium/<userId>/blobs/<uuid>.enc
 */
export async function uploadEncryptedAttachment(
  userId: string,
  file: File,
  onProgress?: (percent: number) => void
): Promise<CloudinaryUploadResult> {
  if (file.size === 0) {
    throw new Error('Empty files cannot be uploaded.');
  }
  if (file.size > MAX_ATTACHMENT_PLAINTEXT_BYTES) {
    throw new Error(`"${file.name}" exceeds the 10 MB maximum file size.`);
  }

  onProgress?.(4);
  const plainBuf = await file.arrayBuffer();
  const blobId = crypto.randomUUID();
  const { ciphertext, fileKey, fileIv } = await encryptAttachmentBytes(userId, blobId, plainBuf);
  onProgress?.(10);

  const base = getCloudinaryApiBase();
  const headers = await getAuthHeaders('application/octet-stream');
  headers['X-Armarium-Blob-Id'] = blobId;

  const cipherBlob = new Blob([ciphertext], { type: 'application/octet-stream' });
  const uploaded = await uploadBinaryWithProgress(`${base}/upload`, headers, cipherBlob, onProgress);

  if (!uploaded.fileUrl || !uploaded.publicId) {
    throw new Error('Server did not return encrypted attachment metadata.');
  }

  const ext = file.name.includes('.')
    ? (file.name.split('.').pop()?.toUpperCase() || 'FILE')
    : 'FILE';
  const cipherSizeBytes =
    typeof uploaded.cipherBytes === 'number' && uploaded.cipherBytes > 0
      ? uploaded.cipherBytes
      : ciphertext.byteLength;

  return {
    fileName: file.name,
    fileMeta: `${ext} · ${formatFileSize(file.size)}`,
    fileUrl: uploaded.fileUrl,
    publicId: uploaded.publicId,
    resourceType: 'raw',
    mimeType: file.type || 'application/octet-stream',
    encryptedFile: true,
    blobId: uploaded.blobId ?? blobId,
    fileKey,
    fileIv,
    fileSizeBytes: file.size,
    cipherSizeBytes,
  };
}

/**
 * On-demand downloads ciphertext from Cloudinary CDN and decrypts it locally
 * in browser memory using the per-file FEK + IV stored inside items.blocks_enc.
 */
export async function fetchAndDecryptAttachment(
  userId: string,
  block: ItemBlock
): Promise<{ blob: Blob; fileName: string; mimeType: string }> {
  if (!block.encryptedFile || !block.blobId || !block.fileKey || !block.fileIv) {
    throw new Error('Missing encryption metadata for this attachment.');
  }
  if (!isSafeCloudinaryCdnUrl(block.fileUrl)) {
    throw new Error('Attachment storage URL is invalid.');
  }

  const response = await fetch(block.fileUrl.trim(), {
    method: 'GET',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`Could not fetch encrypted attachment (HTTP ${response.status}).`);
  }

  const declaredLen = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_ATTACHMENT_CIPHERTEXT_BYTES) {
    throw new Error('Encrypted attachment exceeds maximum allowed size.');
  }

  const cipherBuf = await response.arrayBuffer();
  if (cipherBuf.byteLength === 0 || cipherBuf.byteLength > MAX_ATTACHMENT_CIPHERTEXT_BYTES) {
    throw new Error('Encrypted attachment payload size is invalid.');
  }

  const plainBytes = await decryptAttachmentBytes(
    userId,
    block.blobId,
    block.fileKey,
    block.fileIv,
    cipherBuf
  );

  const fileName = block.value || 'attachment';
  const safeMime = sanitizeDecryptedBlobMime(block.mimeType, fileName);
  return {
    blob: new Blob([plainBytes], { type: safeMime }),
    fileName,
    mimeType: safeMime,
  };
}

/**
 * Option A Delete: destroys either a Phase 4 encrypted blob (reclaiming quota
 * in user_blobs) or a legacy attachment (without affecting Phase 4 quota accounting).
 */
export async function deleteFromCloudinary(
  publicId: string,
  resourceType: 'image' | 'video' | 'raw' = 'raw'
): Promise<boolean> {
  if (!publicId) return true;
  try {
    const base = getCloudinaryApiBase();
    const headers = await getAuthHeaders('application/json');
    const res = await fetch(`${base}/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        action: 'delete',
        publicId,
        resourceType,
      }),
    });
    return res.ok;
  } catch {
    // Best-effort cleanup; callers that need strict confirmation inspect the boolean return
    return false;
  }
}
