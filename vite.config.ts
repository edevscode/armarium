import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const MAX_JSON_BODY_BYTES = 16 * 1024; // 16 KB cap for /delete JSON payloads
const MAX_CIPHERTEXT_BYTES = 10 * 1024 * 1024; // 10 MiB cap (fits Cloudinary Free raw cap)
const DEFAULT_DEV_QUOTA_BYTES = 100 * 1024 * 1024; // 100 MiB default dev quota
const STREAM_SLICE_BYTES = 256 * 1024;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DEFAULT_DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

interface CloudinaryCredentials {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

class HttpBodyError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function parseCloudinaryUrl(rawUrl: string | undefined): CloudinaryCredentials | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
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

function parseAllowedOrigins(raw: string | undefined): Set<string> {
  const configured = (raw ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return new Set(configured.length > 0 ? configured : DEFAULT_DEV_ORIGINS);
}

function applyCorsHeaders(
  res: ServerResponse,
  originHeader: string | undefined,
  allowedOrigins: Set<string>
): boolean {
  res.setHeader('Vary', 'Origin');
  if (!originHeader) return true;
  const normalized = originHeader.trim().replace(/\/+$/, '');
  if (!allowedOrigins.has(normalized)) {
    return false;
  }
  res.setHeader('Access-Control-Allow-Origin', normalized);
  res.setHeader(
    'Access-Control-Allow-Headers',
    'authorization, x-client-info, apikey, content-type, x-armarium-blob-id'
  );
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  return true;
}

function signCloudinaryParams(
  params: Record<string, string | number | undefined>,
  apiSecret: string
): string {
  const payload = Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== '')
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');

  return crypto.createHash('sha1').update(`${payload}${apiSecret}`).digest('hex');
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

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    throw new HttpBodyError(413, 'Request payload too large.');
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpBodyError(413, 'Request payload too large.');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpBodyError(400, 'Invalid JSON request body.');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpBodyError) throw err;
    throw new HttpBodyError(400, 'Invalid JSON request body.');
  }
}

async function readBoundedBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const clHeader = req.headers['content-length'];
  if (typeof clHeader === 'string') {
    const declared = Number(clHeader);
    if (!Number.isFinite(declared) || declared < 0) {
      throw new HttpBodyError(400, 'Invalid Content-Length.');
    }
    if (declared === 0) {
      throw new HttpBodyError(400, 'Empty attachment payload.');
    }
    if (declared > maxBytes) {
      throw new HttpBodyError(413, 'Attachment exceeds the 10 MB maximum file size.');
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpBodyError(413, 'Attachment exceeds the 10 MB maximum file size.');
    }
    chunks.push(buf);
  }

  if (totalBytes === 0) {
    throw new HttpBodyError(400, 'Empty attachment payload.');
  }

  return Buffer.concat(chunks, totalBytes);
}

/**
 * Connects to the fastest reachable IPv4 address for a hostname by racing TCP
 * connections across all resolved A records (avoids ISP-blackholed CDN/ELB IPs).
 */
async function connectFastestIpv4(
  hostname: string,
  port: number,
  connectTimeoutMs: number
): Promise<net.Socket> {
  if (net.isIP(hostname)) {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: hostname, port, timeout: connectTimeoutMs }, () => {
        sock.setTimeout(0);
        resolve(sock);
      });
      sock.once('timeout', () => {
        sock.destroy();
        reject(new Error(`TCP connect timed out (${hostname}:${port})`));
      });
      sock.once('error', reject);
    });
  }

  const ips = await dns.resolve4(hostname);
  if (ips.length === 0) {
    throw new Error(`No IPv4 addresses resolved for ${hostname}`);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let remaining = ips.length;
    const sockets: net.Socket[] = [];

    const failOne = (err: Error) => {
      remaining--;
      if (!settled && remaining === 0) {
        settled = true;
        reject(err);
      }
    };

    for (const ip of ips) {
      const sock = net.connect({ host: ip, port, timeout: connectTimeoutMs });
      sockets.push(sock);

      sock.once('connect', () => {
        if (settled) {
          sock.destroy();
          return;
        }
        settled = true;
        sock.setTimeout(0);
        for (const other of sockets) {
          if (other !== sock) other.destroy();
        }
        resolve(sock);
      });

      sock.once('timeout', () => {
        sock.destroy();
        failOne(new Error(`TCP connect timed out across ${ips.length} IP(s) for ${hostname}`));
      });

      sock.once('error', (err) => {
        sock.destroy();
        failOne(err);
      });
    }
  });
}

async function nodeHttpRequest(
  rawUrl: string,
  options: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    bodyChunks?: Buffer[];
    timeoutMs?: number;
  }
): Promise<{ status: number; bodyText: string }> {
  const parsed = new URL(rawUrl);
  const isHttp = parsed.protocol === 'http:';
  const port = parsed.port ? Number(parsed.port) : isHttp ? 80 : 443;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const connectTimeoutMs = Math.min(8_000, timeoutMs);

  const tcpSocket = await connectFastestIpv4(parsed.hostname, port, connectTimeoutMs);
  const socket: net.Socket = isHttp
    ? tcpSocket
    : tls.connect({ socket: tcpSocket, servername: parsed.hostname });

  return new Promise((resolve, reject) => {
    const transport = isHttp ? http : https;
    const req = transport.request(
      parsed,
      {
        method: options.method,
        headers: options.headers,
        timeout: timeoutMs,
        createConnection: () => socket,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer | string) => {
          chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Upstream request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      socket.destroy();
      reject(err);
    });

    const bodyChunks = options.bodyChunks;
    if (!bodyChunks || bodyChunks.length === 0) {
      req.end();
      return;
    }

    let idx = 0;
    const writeNext = () => {
      while (idx < bodyChunks.length) {
        const chunk = bodyChunks[idx++];
        if (!req.write(chunk)) {
          req.once('drain', writeNext);
          return;
        }
      }
      req.end();
    };
    writeNext();
  });
}

function buildStreamingMultipart(
  fields: Record<string, string>,
  fileName: string,
  fileBytes: Buffer
): { contentType: string; contentLength: number; chunks: Buffer[] } {
  const boundary = `----armarium${crypto.randomUUID().replace(/-/g, '')}`;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
    );
  }
  parts.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const head = Buffer.from(parts.join(''), 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const contentLength = head.byteLength + fileBytes.byteLength + tail.byteLength;

  const chunks: Buffer[] = [head];
  for (let offset = 0; offset < fileBytes.byteLength; offset += STREAM_SLICE_BYTES) {
    chunks.push(fileBytes.subarray(offset, Math.min(offset + STREAM_SLICE_BYTES, fileBytes.byteLength)));
  }
  chunks.push(tail);

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength,
    chunks,
  };
}

async function verifySupabaseUser(
  authHeader: string | undefined,
  supabaseUrl: string | undefined,
  supabaseAnonKey: string | undefined
): Promise<
  | { ok: true; id: string }
  | { ok: false; status: 401 | 503; error: string }
> {
  if (!authHeader?.startsWith('Bearer ') || !supabaseUrl || !supabaseAnonKey) {
    return { ok: false, status: 401, error: 'Unauthorized.' };
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await nodeHttpRequest(`${supabaseUrl.replace(/\/+$/, '')}/auth/v1/user`, {
        method: 'GET',
        headers: {
          Authorization: authHeader,
          apikey: supabaseAnonKey,
        },
        timeoutMs: 10_000,
      });
      if (response.status < 200 || response.status >= 300) {
        console.error('[armarium-cloudinary-dev] Supabase auth verify returned HTTP', response.status);
        return { ok: false, status: 401, error: 'Unauthorized.' };
      }
      const data = JSON.parse(response.bodyText) as { id?: string };
      return data.id
        ? { ok: true, id: data.id }
        : { ok: false, status: 401, error: 'Unauthorized.' };
    } catch (err) {
      if (attempt === 2) {
        console.error(
          '[armarium-cloudinary-dev] Supabase auth verify network error:',
          err instanceof Error ? err.message : String(err)
        );
        return {
          ok: false,
          status: 503,
          error:
            'Local dev server timed out reaching Supabase Auth. Retry, check DNS/VPN, or point VITE_CLOUDINARY_API_BASE to your Supabase Edge Function.',
        };
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return { ok: false, status: 503, error: 'Unable to reach Supabase Auth.' };
}

async function callServiceRoleRpc<T>(
  supabaseUrl: string,
  serviceRoleKey: string,
  rpcName: string,
  args: Record<string, unknown>
): Promise<{ ok: true; data: T } | { ok: false; code?: string; message?: string }> {
  const payload = Buffer.from(JSON.stringify(args), 'utf8');
  const res = await nodeHttpRequest(`${supabaseUrl.replace(/\/+$/, '')}/rest/v1/rpc/${rpcName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(payload.byteLength),
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
    bodyChunks: [payload],
    timeoutMs: 15_000,
  });

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(res.bodyText);
  } catch {
    // Non-JSON response
  }

  if (res.status < 200 || res.status >= 300) {
    const errObj = (parsed && typeof parsed === 'object' ? parsed : {}) as {
      code?: string;
      message?: string;
    };
    return { ok: false, code: errObj.code, message: errObj.message };
  }
  const row = Array.isArray(parsed) ? (parsed[0] as T) : (parsed as T);
  return { ok: true, data: row };
}

async function destroyOnCloudinary(
  creds: CloudinaryCredentials,
  publicId: string,
  resourceType: 'image' | 'video' | 'raw'
): Promise<{ ok: boolean; result: string }> {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signCloudinaryParams(
    { invalidate: 'true', public_id: publicId, timestamp },
    creds.apiSecret
  );

  const formBuf = Buffer.from(
    new URLSearchParams({
      public_id: publicId,
      api_key: creds.apiKey,
      timestamp: String(timestamp),
      invalidate: 'true',
      signature,
    }).toString(),
    'utf8'
  );

  const destroyRes = await nodeHttpRequest(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(creds.cloudName)}/${resourceType}/destroy`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(formBuf.byteLength),
      },
      bodyChunks: [formBuf],
      timeoutMs: 20_000,
    }
  );

  let destroyData: { result?: string; error?: { message?: string } } = {};
  try {
    destroyData = JSON.parse(destroyRes.bodyText) as {
      result?: string;
      error?: { message?: string };
    };
  } catch {
    // Non-JSON response
  }

  if (destroyRes.status < 200 || destroyRes.status >= 300) {
    console.error(
      '[armarium-cloudinary-dev] Upstream destroy failed:',
      destroyRes.status,
      destroyData.error?.message ?? 'no error message'
    );
    return { ok: false, result: 'error' };
  }

  const result =
    destroyData.result === 'ok' || destroyData.result === 'not found'
      ? destroyData.result
      : 'unknown';
  return { ok: result === 'ok' || result === 'not found', result };
}

function cloudinaryDevMiddlewarePlugin(env: Record<string, string>): Plugin {
  // Dev-only fallback quota ledger used only when SUPABASE_SERVICE_ROLE_KEY is absent from local .env.
  // Tracks strictly Phase 4 encrypted blobs so legacy deletes never alter quota accounting.
  const devQuotaUsed = new Map<string, number>();
  const devBlobSizes = new Map<string, { userId: string; publicId: string; sizeBytes: number }>();

  return {
    name: 'armarium-cloudinary-api',
    configureServer(server) {
      const creds = parseCloudinaryUrl(env.CLOUDINARY_URL);
      const supabaseUrl = env.VITE_SUPABASE_URL;
      const supabaseAnonKey = env.VITE_SUPABASE_ANON_KEY;
      const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
      const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);

      server.middlewares.use(async (req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0];
        if (!pathname.startsWith('/api/cloudinary/')) {
          next();
          return;
        }

        const isUpload = pathname === '/api/cloudinary/upload';
        const isDelete = pathname === '/api/cloudinary/delete';

        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        const corsAllowed = applyCorsHeaders(res, origin, allowedOrigins);

        if (req.method === 'OPTIONS') {
          if (!corsAllowed) {
            sendJson(res, 403, { error: 'Origin not allowed.' });
            return;
          }
          res.statusCode = 204;
          res.end();
          return;
        }

        if (!corsAllowed) {
          sendJson(res, 403, { error: 'Origin not allowed.' });
          return;
        }

        if (!isUpload && !isDelete) {
          // Legacy /api/cloudinary/sign has been removed in Phase 4
          sendJson(res, 404, { error: 'Not found.' });
          return;
        }

        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }

        if (!creds) {
          sendJson(res, 500, { error: 'Media service is not configured.' });
          return;
        }

        // Auth check runs unconditionally, independent of Origin / CORS headers
        const authResult = await verifySupabaseUser(
          req.headers.authorization,
          supabaseUrl,
          supabaseAnonKey
        );
        if (!authResult.ok) {
          sendJson(res, authResult.status, { error: authResult.error });
          return;
        }
        const user = { id: authResult.id };

        try {
          if (isUpload) {
            const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
            if (!contentType.startsWith('application/octet-stream')) {
              sendJson(res, 400, {
                error: 'Encrypted uploads must use application/octet-stream.',
              });
              return;
            }

            const blobId = String(req.headers['x-armarium-blob-id'] ?? '')
              .trim()
              .toLowerCase();
            if (!UUID_V4_RE.test(blobId)) {
              sendJson(res, 400, { error: 'Invalid attachment blob identifier.' });
              return;
            }

            const cipherBytes = await readBoundedBinaryBody(req, MAX_CIPHERTEXT_BYTES);
            const publicId = `armarium/${user.id}/blobs/${blobId}.enc`;
            const useDbQuota = Boolean(supabaseUrl && serviceRoleKey);

            let usedBytes = 0;
            let quotaBytes = DEFAULT_DEV_QUOTA_BYTES;

            if (useDbQuota && supabaseUrl && serviceRoleKey) {
              const reserveRes = await callServiceRoleRpc<{
                reserved: boolean;
                used_bytes: number;
                quota_bytes: number;
                remaining_bytes: number;
              }>(supabaseUrl, serviceRoleKey, 'reserve_user_blob', {
                p_user_id: user.id,
                p_blob_id: blobId,
                p_public_id: publicId,
                p_size_bytes: cipherBytes.byteLength,
              });

              if (!reserveRes.ok) {
                if (reserveRes.code === '23505') {
                  sendJson(res, 409, { error: 'Duplicate attachment upload.' });
                  return;
                }
                if (reserveRes.message?.includes('Vault must be initialized')) {
                  sendJson(res, 403, {
                    error: 'Initialize your vault before uploading encrypted attachments.',
                  });
                  return;
                }
                sendJson(res, 500, { error: 'Unable to verify storage quota.' });
                return;
              }

              if (!reserveRes.data?.reserved) {
                sendJson(res, 413, {
                  error: 'Storage quota exceeded. Delete unused attachments to free space.',
                  usedBytes: Number(reserveRes.data?.used_bytes ?? 0),
                  quotaBytes: Number(reserveRes.data?.quota_bytes ?? DEFAULT_DEV_QUOTA_BYTES),
                  remainingBytes: Number(reserveRes.data?.remaining_bytes ?? 0),
                });
                return;
              }

              usedBytes = Number(reserveRes.data.used_bytes);
              quotaBytes = Number(reserveRes.data.quota_bytes);
            } else {
              if (devBlobSizes.has(blobId)) {
                sendJson(res, 409, { error: 'Duplicate attachment upload.' });
                return;
              }
              const cur = devQuotaUsed.get(user.id) ?? 0;
              if (cur + cipherBytes.byteLength > DEFAULT_DEV_QUOTA_BYTES) {
                sendJson(res, 413, {
                  error: 'Storage quota exceeded. Delete unused attachments to free space.',
                  usedBytes: cur,
                  quotaBytes: DEFAULT_DEV_QUOTA_BYTES,
                  remainingBytes: Math.max(0, DEFAULT_DEV_QUOTA_BYTES - cur),
                });
                return;
              }
              usedBytes = cur + cipherBytes.byteLength;
              devQuotaUsed.set(user.id, usedBytes);
              devBlobSizes.set(blobId, {
                userId: user.id,
                publicId,
                sizeBytes: cipherBytes.byteLength,
              });
            }

            const releaseReservation = async () => {
              if (useDbQuota && supabaseUrl && serviceRoleKey) {
                await callServiceRoleRpc(supabaseUrl, serviceRoleKey, 'release_user_blob', {
                  p_user_id: user.id,
                  p_blob_id: blobId,
                }).catch(() => {});
              } else {
                const rec = devBlobSizes.get(blobId);
                if (rec) {
                  devQuotaUsed.set(
                    rec.userId,
                    Math.max(0, (devQuotaUsed.get(rec.userId) ?? 0) - rec.sizeBytes)
                  );
                  devBlobSizes.delete(blobId);
                }
              }
            };

            let cloudinaryUploaded = false;
            try {
              const timestamp = String(Math.floor(Date.now() / 1000));
              const overwrite = 'false';
              const signature = signCloudinaryParams(
                { overwrite, public_id: publicId, timestamp },
                creds.apiSecret
              );

              const mp = buildStreamingMultipart(
                {
                  api_key: creds.apiKey,
                  timestamp,
                  public_id: publicId,
                  overwrite,
                  signature,
                },
                `${blobId}.enc`,
                cipherBytes
              );

              const upRes = await nodeHttpRequest(
                `https://api.cloudinary.com/v1_1/${encodeURIComponent(creds.cloudName)}/raw/upload`,
                {
                  method: 'POST',
                  headers: {
                    'Content-Type': mp.contentType,
                    'Content-Length': String(mp.contentLength),
                  },
                  bodyChunks: mp.chunks,
                  timeoutMs: 60_000,
                }
              );

              let uploaded: {
                secure_url?: string;
                public_id?: string;
                bytes?: number;
                error?: { message?: string };
              } = {};
              try {
                uploaded = JSON.parse(upRes.bodyText) as typeof uploaded;
              } catch {
                // Non-JSON upstream body
              }

              if (
                upRes.status < 200 ||
                upRes.status >= 300 ||
                !uploaded.secure_url ||
                !uploaded.public_id
              ) {
                console.error(
                  '[armarium-cloudinary-dev] Upstream /raw/upload failed:',
                  upRes.status,
                  uploaded.error?.message ?? 'missing secure_url/public_id'
                );
                await releaseReservation();
                sendJson(res, 502, { error: 'Could not upload encrypted attachment.' });
                return;
              }

              cloudinaryUploaded = true;
              const confirmedBytes =
                typeof uploaded.bytes === 'number' && uploaded.bytes > 0
                  ? uploaded.bytes
                  : cipherBytes.byteLength;

              if (useDbQuota && supabaseUrl && serviceRoleKey) {
                const finRes = await callServiceRoleRpc<{
                  used_bytes: number;
                  quota_bytes: number;
                }>(supabaseUrl, serviceRoleKey, 'finalize_user_blob', {
                  p_user_id: user.id,
                  p_blob_id: blobId,
                  p_confirmed_bytes: confirmedBytes,
                });
                if (!finRes.ok) {
                  throw new Error('Finalize failed');
                }
                usedBytes = Number(finRes.data?.used_bytes ?? usedBytes);
                quotaBytes = Number(finRes.data?.quota_bytes ?? quotaBytes);
              } else {
                const rec = devBlobSizes.get(blobId);
                if (rec && rec.sizeBytes !== confirmedBytes) {
                  usedBytes = Math.max(
                    0,
                    (devQuotaUsed.get(user.id) ?? 0) + (confirmedBytes - rec.sizeBytes)
                  );
                  devQuotaUsed.set(user.id, usedBytes);
                  rec.sizeBytes = confirmedBytes;
                }
              }

              sendJson(res, 200, {
                blobId,
                publicId: uploaded.public_id,
                fileUrl: uploaded.secure_url,
                resourceType: 'raw',
                cipherBytes: confirmedBytes,
                usedBytes,
                quotaBytes,
              });
              return;
            } catch (err) {
              console.error(
                '[armarium-cloudinary-dev] Upload exception:',
                err instanceof Error ? `${err.name}: ${err.message}` : String(err)
              );
              if (cloudinaryUploaded) {
                await destroyOnCloudinary(creds, publicId, 'raw').catch(() => {});
              }
              await releaseReservation();
              sendJson(res, 502, { error: 'Could not upload encrypted attachment.' });
              return;
            }
          }

          // POST /api/cloudinary/delete — Option A: supports Phase 4 blobs (+ quota reclaim)
          // and legacy assets (without altering Phase 4 quota accounting)
          const body = await readJsonBody(req);
          const publicId = typeof body.publicId === 'string' ? body.publicId.trim() : '';
          const rawType = typeof body.resourceType === 'string' ? body.resourceType : 'raw';

          const check = validateOwnedPublicId(publicId, user.id);
          if (!check.ok) {
            sendJson(res, check.status, { error: check.error });
            return;
          }

          const resourceType: 'image' | 'video' | 'raw' = check.isEncryptedBlob
            ? 'raw'
            : rawType === 'image' || rawType === 'video'
              ? rawType
              : 'raw';

          const destroyed = await destroyOnCloudinary(creds, publicId, resourceType);
          if (!destroyed.ok) {
            sendJson(res, 502, { error: 'Could not delete media asset.' });
            return;
          }

          let reclaimed = false;
          if (check.isEncryptedBlob) {
            if (supabaseUrl && serviceRoleKey) {
              let delRes = await callServiceRoleRpc<{ reclaimed?: boolean }>(
                supabaseUrl,
                serviceRoleKey,
                'delete_user_blob',
                { p_user_id: user.id, p_public_id: publicId }
              );
              if (!delRes.ok) {
                delRes = await callServiceRoleRpc<{ reclaimed?: boolean }>(
                  supabaseUrl,
                  serviceRoleKey,
                  'delete_user_blob',
                  { p_user_id: user.id, p_public_id: publicId }
                );
              }
              if (!delRes.ok) {
                sendJson(res, 500, {
                  error: 'Could not reconcile storage quota after deletion. Please retry.',
                });
                return;
              }
              reclaimed = Boolean(delRes.data?.reclaimed);
            } else {
              for (const [id, rec] of devBlobSizes.entries()) {
                if (rec.userId === user.id && rec.publicId === publicId) {
                  devQuotaUsed.set(
                    user.id,
                    Math.max(0, (devQuotaUsed.get(user.id) ?? 0) - rec.sizeBytes)
                  );
                  devBlobSizes.delete(id);
                  reclaimed = true;
                  break;
                }
              }
            }
          }

          sendJson(res, 200, { ok: true, result: destroyed.result, reclaimed });
        } catch (err) {
          if (err instanceof HttpBodyError) {
            sendJson(res, err.status, { error: err.message });
            return;
          }
          sendJson(res, 500, { error: 'Media request failed.' });
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    plugins: [react(), tailwindcss(), cloudinaryDevMiddlewarePlugin(env)],
  };
});
