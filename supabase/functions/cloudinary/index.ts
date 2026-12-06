// Production Supabase Edge Function for ARMARIUM Phase 4 encrypted blob uploads
// and Option A deletes (supports both Phase 4 encrypted blobs and legacy assets).
// Legacy /sign endpoint has been removed to prevent plaintext uploads and quota bypasses.
//
// Deploy with:
//   supabase secrets set CLOUDINARY_URL="cloudinary://API_KEY:API_SECRET@CLOUD_NAME"
//   supabase secrets set ALLOWED_ORIGINS="https://your-app.example.com"
//   supabase functions deploy cloudinary
//
// Note: SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY are
// automatically injected by the Supabase Edge Function runtime.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.120.0';

const MAX_JSON_BODY_BYTES = 16 * 1024; // 16 KB cap for /delete JSON payloads
const MAX_CIPHERTEXT_BYTES = 10 * 1024 * 1024; // 10 MiB cap (fits Cloudinary Free raw cap)
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function parseAllowedOrigins(): Set<string> {
  const raw = Deno.env.get('ALLOWED_ORIGINS') ?? '';
  return new Set(
    raw
      .split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );
}

function buildCorsHeaders(
  origin: string | null,
  allowedOrigins: Set<string>
): {
  headers: Record<string, string>;
  allowed: boolean;
} {
  const headers: Record<string, string> = { Vary: 'Origin' };
  if (!origin) {
    return { headers, allowed: true };
  }
  const normalized = origin.trim().replace(/\/+$/, '');
  if (!allowedOrigins.has(normalized)) {
    return { headers, allowed: false };
  }
  headers['Access-Control-Allow-Origin'] = normalized;
  headers['Access-Control-Allow-Headers'] =
    'authorization, x-client-info, apikey, content-type, x-armarium-blob-id';
  headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
  return { headers, allowed: true };
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  corsHeaders: Record<string, string>
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function parseCloudinaryUrl(rawUrl: string | undefined) {
  if (!rawUrl) return null;
  try {
    const cleaned = rawUrl.trim().replace(/^['"]|['"]$/g, '');
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'cloudinary:') return null;
    const cloudName = parsed.hostname;
    const apiKey = decodeURIComponent(parsed.username);
    const apiSecret = decodeURIComponent(parsed.password);
    if (!cloudName || !apiKey || !apiSecret) return null;
    return { cloudName, apiKey, apiSecret };
  } catch {
    return null;
  }
}

async function sha1Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function signCloudinaryParams(
  params: Record<string, string | number | undefined>,
  apiSecret: string
): Promise<string> {
  const payload = Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== '')
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
  return sha1Hex(`${payload}${apiSecret}`);
}

function validateOwnedPublicId(
  publicId: string,
  userId: string
): { ok: true; isEncryptedBlob: boolean } | { ok: false; status: number; error: string } {
  if (!publicId || publicId.length > 300) {
    return { ok: false, status: 400, error: 'Invalid asset identifier.' };
  }
  if (
    publicId.includes('..') ||
    publicId.includes('//') ||
    !/^[a-zA-Z0-9/._-]+$/.test(publicId)
  ) {
    return { ok: false, status: 400, error: 'Invalid asset identifier format.' };
  }
  const segments = publicId.split('/');
  if (segments.length < 3 || segments.some((s) => !s || s === '.' || s === '..')) {
    return { ok: false, status: 400, error: 'Invalid asset identifier format.' };
  }
  if (!publicId.startsWith(`armarium/${userId}/`)) {
    return { ok: false, status: 403, error: 'Forbidden.' };
  }
  const isEncryptedBlob =
    segments.length === 4 &&
    segments[2] === 'blobs' &&
    segments[3].endsWith('.enc') &&
    UUID_V4_RE.test(segments[3].slice(0, -4));
  return { ok: true, isEncryptedBlob };
}

async function readBoundedJson(req: Request): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; error: string }
> {
  const clHeader = req.headers.get('content-length');
  if (clHeader !== null && Number(clHeader) > MAX_JSON_BODY_BYTES) {
    return { ok: false, status: 413, error: 'Request payload too large.' };
  }

  const reader = req.body?.getReader();
  if (!reader) return { ok: true, body: {} };

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, status: 413, error: 'Request payload too large.' };
      }
      chunks.push(value);
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const raw = new TextDecoder().decode(merged).trim();
  if (!raw) return { ok: true, body: {} };

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'Invalid JSON request body.' };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body.' };
  }
}

async function readBoundedBinary(
  req: Request,
  maxBytes: number
): Promise<
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; status: number; error: string }
> {
  const clHeader = req.headers.get('content-length');
  let declaredLen: number | null = null;
  if (clHeader !== null) {
    const parsed = Number(clHeader);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return { ok: false, status: 400, error: 'Invalid Content-Length.' };
    }
    if (parsed === 0) {
      return { ok: false, status: 400, error: 'Empty attachment payload.' };
    }
    if (parsed > maxBytes) {
      return { ok: false, status: 413, error: 'Attachment exceeds the 10 MB maximum file size.' };
    }
    declaredLen = Math.floor(parsed);
  }

  const reader = req.body?.getReader();
  if (!reader) {
    return { ok: false, status: 400, error: 'Empty attachment payload.' };
  }

  // Single exact allocation when Content-Length is known (avoids 2x concat peak RAM)
  if (declaredLen !== null) {
    const out = new Uint8Array(new ArrayBuffer(declaredLen));
    let offset = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (offset + value.byteLength > declaredLen) {
          await reader.cancel();
          return {
            ok: false,
            status: 413,
            error: 'Attachment exceeds declared payload size.',
          };
        }
        out.set(value, offset);
        offset += value.byteLength;
      }
    }
    if (offset === 0) {
      return { ok: false, status: 400, error: 'Empty attachment payload.' };
    }
    return { ok: true, bytes: offset === declaredLen ? out : out.slice(0, offset) };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return {
          ok: false,
          status: 413,
          error: 'Attachment exceeds the 10 MB maximum file size.',
        };
      }
      chunks.push(value);
    }
  }

  if (total === 0) {
    return { ok: false, status: 400, error: 'Empty attachment payload.' };
  }

  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

async function destroyOnCloudinary(
  creds: { cloudName: string; apiKey: string; apiSecret: string },
  publicId: string,
  resourceType: 'image' | 'video' | 'raw'
): Promise<{ ok: boolean; result: string }> {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signCloudinaryParams(
    { invalidate: 'true', public_id: publicId, timestamp },
    creds.apiSecret
  );

  const form = new URLSearchParams({
    public_id: publicId,
    api_key: creds.apiKey,
    timestamp: String(timestamp),
    invalidate: 'true',
    signature,
  });

  const destroyRes = await fetch(
    `https://api.cloudinary.com/v1_1/${creds.cloudName}/${resourceType}/destroy`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }
  );

  const destroyData = (await destroyRes.json().catch(() => ({}))) as { result?: string };
  if (!destroyRes.ok) {
    return { ok: false, result: 'error' };
  }

  const result =
    destroyData.result === 'ok' || destroyData.result === 'not found'
      ? destroyData.result
      : 'unknown';
  return { ok: result === 'ok' || result === 'not found', result };
}

function getServiceRoleClient(): SupabaseClient | null {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!url || !serviceKey) return null;
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

Deno.serve(async (req) => {
  const allowedOrigins = parseAllowedOrigins();
  const { headers: corsHeaders, allowed: corsAllowed } = buildCorsHeaders(
    req.headers.get('Origin'),
    allowedOrigins
  );

  if (req.method === 'OPTIONS') {
    if (!corsAllowed) {
      return jsonResponse(403, { error: 'Origin not allowed.' }, corsHeaders);
    }
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (!corsAllowed) {
    return jsonResponse(403, { error: 'Origin not allowed.' }, corsHeaders);
  }

  if (req.method !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed.' }, corsHeaders);
  }

  const url = new URL(req.url);
  const isUpload = url.pathname.endsWith('/upload');
  const isDelete = url.pathname.endsWith('/delete');

  if (!isUpload && !isDelete) {
    return jsonResponse(404, { error: 'Not found.' }, corsHeaders);
  }

  const creds = parseCloudinaryUrl(Deno.env.get('CLOUDINARY_URL'));
  if (!creds) {
    return jsonResponse(500, { error: 'Media service is not configured.' }, corsHeaders);
  }

  // JWT verification runs unconditionally, independent of Origin / CORS headers
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return jsonResponse(401, { error: 'Unauthorized.' }, corsHeaders);
  }

  const userClient = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    { global: { headers: { Authorization: authHeader } } }
  );

  const {
    data: { user },
    error: authError,
  } = await userClient.auth.getUser();

  if (authError || !user) {
    return jsonResponse(401, { error: 'Unauthorized.' }, corsHeaders);
  }

  const adminClient = getServiceRoleClient();

  try {
    // ------------------------------------------------------------------------
    // POST /upload — Model A Encrypted Binary Proxy + Atomic Quota Enforcement
    // ------------------------------------------------------------------------
    if (isUpload) {
      if (!adminClient) {
        return jsonResponse(500, { error: 'Storage quota service is not configured.' }, corsHeaders);
      }

      const contentType = (req.headers.get('content-type') ?? '').toLowerCase();
      if (!contentType.startsWith('application/octet-stream')) {
        return jsonResponse(
          400,
          { error: 'Encrypted uploads must use application/octet-stream.' },
          corsHeaders
        );
      }

      const blobId = (req.headers.get('x-armarium-blob-id') ?? '').trim().toLowerCase();
      if (!UUID_V4_RE.test(blobId)) {
        return jsonResponse(400, { error: 'Invalid attachment blob identifier.' }, corsHeaders);
      }

      const bodyRes = await readBoundedBinary(req, MAX_CIPHERTEXT_BYTES);
      if (!bodyRes.ok) {
        return jsonResponse(bodyRes.status, { error: bodyRes.error }, corsHeaders);
      }

      const cipherBytes = bodyRes.bytes;
      const publicId = `armarium/${user.id}/blobs/${blobId}.enc`;

      // Atomically lock user_vaults FOR UPDATE and reserve exact ciphertext bytes
      const { data: reserveRows, error: reserveErr } = await adminClient.rpc('reserve_user_blob', {
        p_user_id: user.id,
        p_blob_id: blobId,
        p_public_id: publicId,
        p_size_bytes: cipherBytes.byteLength,
      });

      if (reserveErr) {
        if (reserveErr.code === '23505') {
          return jsonResponse(409, { error: 'Duplicate attachment upload.' }, corsHeaders);
        }
        if (reserveErr.message?.includes('Vault must be initialized')) {
          return jsonResponse(
            403,
            { error: 'Initialize your vault before uploading encrypted attachments.' },
            corsHeaders
          );
        }
        return jsonResponse(500, { error: 'Unable to verify storage quota.' }, corsHeaders);
      }

      const reservation = (Array.isArray(reserveRows) ? reserveRows[0] : reserveRows) as
        | {
            reserved: boolean;
            used_bytes: number;
            quota_bytes: number;
            remaining_bytes: number;
          }
        | undefined;

      if (!reservation?.reserved) {
        return jsonResponse(
          413,
          {
            error: 'Storage quota exceeded. Delete unused attachments to free space.',
            usedBytes: Number(reservation?.used_bytes ?? 0),
            quotaBytes: Number(reservation?.quota_bytes ?? 104857600),
            remainingBytes: Number(reservation?.remaining_bytes ?? 0),
          },
          corsHeaders
        );
      }

      let cloudinaryUploaded = false;
      try {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const overwrite = 'false';
        const signature = await signCloudinaryParams(
          { overwrite, public_id: publicId, timestamp },
          creds.apiSecret
        );

        const form = new FormData();
        form.append(
          'file',
          new Blob([cipherBytes], { type: 'application/octet-stream' }),
          `${blobId}.enc`
        );
        form.append('api_key', creds.apiKey);
        form.append('timestamp', timestamp);
        form.append('public_id', publicId);
        form.append('overwrite', overwrite);
        form.append('signature', signature);

        const upRes = await fetch(
          `https://api.cloudinary.com/v1_1/${encodeURIComponent(creds.cloudName)}/raw/upload`,
          {
            method: 'POST',
            body: form,
            signal: AbortSignal.timeout(60_000),
          }
        );

        const uploaded = (await upRes.json().catch(() => ({}))) as {
          secure_url?: string;
          public_id?: string;
          bytes?: number;
          error?: { message?: string };
        };

        if (!upRes.ok || !uploaded.secure_url || !uploaded.public_id) {
          console.error(
            '[cloudinary] upstream /raw/upload failed:',
            upRes.status,
            uploaded.error?.message ?? 'missing secure_url/public_id'
          );
          await adminClient.rpc('release_user_blob', {
            p_user_id: user.id,
            p_blob_id: blobId,
          });
          return jsonResponse(502, { error: 'Could not upload encrypted attachment.' }, corsHeaders);
        }

        cloudinaryUploaded = true;
        const confirmedBytes =
          typeof uploaded.bytes === 'number' && uploaded.bytes > 0
            ? uploaded.bytes
            : cipherBytes.byteLength;

        const { data: finRows, error: finErr } = await adminClient.rpc('finalize_user_blob', {
          p_user_id: user.id,
          p_blob_id: blobId,
          p_confirmed_bytes: confirmedBytes,
        });

        if (finErr) {
          throw finErr;
        }

        const finalized = (Array.isArray(finRows) ? finRows[0] : finRows) as
          | { used_bytes: number; quota_bytes: number }
          | undefined;

        return jsonResponse(
          200,
          {
            blobId,
            publicId: uploaded.public_id,
            fileUrl: uploaded.secure_url,
            resourceType: 'raw',
            cipherBytes: confirmedBytes,
            usedBytes: Number(finalized?.used_bytes ?? reservation.used_bytes),
            quotaBytes: Number(finalized?.quota_bytes ?? reservation.quota_bytes),
          },
          corsHeaders
        );
      } catch (err) {
        console.error(
          '[cloudinary] upload exception:',
          err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        );
        if (cloudinaryUploaded) {
          try {
            await destroyOnCloudinary(creds, publicId, 'raw');
          } catch {
            // Best-effort cleanup
          }
        }
        try {
          await adminClient.rpc('release_user_blob', {
            p_user_id: user.id,
            p_blob_id: blobId,
          });
        } catch {
          // Best-effort quota release
        }
        return jsonResponse(502, { error: 'Could not upload encrypted attachment.' }, corsHeaders);
      }
    }

    // ------------------------------------------------------------------------
    // POST /delete — Option A: Destroys Phase 4 Blobs (+ Quota Reclaim) OR
    //                Legacy Assets (Without Affecting Phase 4 Quota Accounting)
    // ------------------------------------------------------------------------
    const parsedBody = await readBoundedJson(req);
    if (!parsedBody.ok) {
      return jsonResponse(parsedBody.status, { error: parsedBody.error }, corsHeaders);
    }

    const body = parsedBody.body;
    const publicId = typeof body.publicId === 'string' ? body.publicId.trim() : '';
    const rawType = typeof body.resourceType === 'string' ? body.resourceType : 'raw';

    const check = validateOwnedPublicId(publicId, user.id);
    if (!check.ok) {
      return jsonResponse(check.status, { error: check.error }, corsHeaders);
    }

    if (check.isEncryptedBlob && !adminClient) {
      return jsonResponse(500, { error: 'Storage quota service is not configured.' }, corsHeaders);
    }

    const resourceType: 'image' | 'video' | 'raw' = check.isEncryptedBlob
      ? 'raw'
      : rawType === 'image' || rawType === 'video'
        ? rawType
        : 'raw';

    const destroyed = await destroyOnCloudinary(creds, publicId, resourceType);
    if (!destroyed.ok) {
      return jsonResponse(502, { error: 'Could not delete media asset.' }, corsHeaders);
    }

    // Option A guarantee: only Phase 4 encrypted blobs reclaim user_blobs quota.
    // Legacy attachments have no user_blobs ledger row and never alter storage_used_bytes.
    let reclaimed = false;
    if (check.isEncryptedBlob && adminClient) {
      let delResult = await adminClient.rpc('delete_user_blob', {
        p_user_id: user.id,
        p_public_id: publicId,
      });
      if (delResult.error) {
        delResult = await adminClient.rpc('delete_user_blob', {
          p_user_id: user.id,
          p_public_id: publicId,
        });
      }
      if (delResult.error) {
        console.error('[cloudinary] delete_user_blob reconciliation failed:', delResult.error.code);
        return jsonResponse(
          500,
          { error: 'Could not reconcile storage quota after deletion. Please retry.' },
          corsHeaders
        );
      }
      const delRows = delResult.data;
      const rec = (Array.isArray(delRows) ? delRows[0] : delRows) as
        | { reclaimed?: boolean }
        | undefined;
      reclaimed = Boolean(rec?.reclaimed);
    }

    return jsonResponse(
      200,
      { ok: true, result: destroyed.result, reclaimed },
      corsHeaders
    );
  } catch {
    return jsonResponse(500, { error: 'Media request failed.' }, corsHeaders);
  }
});
