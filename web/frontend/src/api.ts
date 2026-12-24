/** Same-origin API client for the authenticated panel. */

import type {
  ApiToken,
  BackupStatus,
  CreatedToken,
  DuplicateCheckResult,
  FileListResponse,
  FileInfo,
  MeResponse,
  UploadResult,
} from '../../shared/types.js';

import { ApiError, parseResponse, parseUploadResult, parseDuplicateResult } from '../../shared/api.js';
export { ApiError, parseUploadResult } from '../../shared/api.js';

/** Perform a request and unwrap the `{ success, data }` envelope. */
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const timeout = AbortSignal.timeout(path === '/api/backup/run' ? 120_000 : 15_000);
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : 'network_error', 0);
  }
  if (response.status === 204) return undefined as T;
  const payload: unknown = await response.json().catch(() => null);
  return parseResponse(payload, response.status) as T;
}

// Auth

export function login(
  username: string,
  password: string,
  turnstileToken: string,
): Promise<void> {
  return request<void>('/api/login', {
    method: 'POST',
    body: JSON.stringify({
      username,
      password,
      'cf-turnstile-response': turnstileToken,
    }),
  });
}

export function logout(options?: { all?: boolean }): Promise<void> {
  return request<void>('/api/logout', {
    method: 'POST',
    ...(options?.all ? { body: JSON.stringify({ all: true }) } : {}),
  });
}

export function me(): Promise<MeResponse> {
  return request<MeResponse>('/api/me');
}

// Upload

export function checkDuplicate(
  sha256: string,
): Promise<DuplicateCheckResult> {
  return request<unknown>('/api/upload/check', {
    method: 'POST',
    body: JSON.stringify({ sha256 }),
  }).then(parseDuplicateResult);
}

/** Multipart upload with progress reporting. */
export async function uploadFile(
  file: File,
  sha256: string,
  onProgress?: (fraction: number) => void,
  thumbnail?: File | null,
): Promise<UploadResult> {
  const form = new FormData();
  // The filename travels inside the multipart body, which is the only place
  // the server reads it from. Do NOT mirror it into a header: HTTP header
  // values are restricted to ISO-8859-1, so a Chinese filename would either
  // be mangled or throw a SyntaxError at setRequestHeader().
  form.append('file', file, file.name);
  if (thumbnail) form.append('thumbnail', thumbnail, thumbnail.name);

  // Use XHR rather than fetch: it is still the only way to observe upload
  // progress for a multipart body.
  return new Promise<UploadResult>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload', true);
    xhr.withCredentials = true;
    xhr.timeout = 120_000;
    xhr.setRequestHeader('X-File-SHA256', sha256);
    xhr.setRequestHeader('Accept', 'application/json');

    if (onProgress) {
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && event.total > 0) {
          onProgress(event.loaded / event.total);
        }
      });
    }

    xhr.addEventListener('timeout', () => reject(new ApiError('timeout', 0)));
    xhr.addEventListener('error', () => reject(new ApiError('network_error', 0)));
    xhr.addEventListener('abort', () => reject(new ApiError('aborted', 0)));

    xhr.addEventListener('load', () => {
      try { resolve(parseUploadResult(JSON.parse(xhr.responseText) as unknown, xhr.status)); }
      catch (error) { reject(error instanceof ApiError ? error : new ApiError('invalid_response', xhr.status)); }
    });

    xhr.send(form);
  });
}

// Files

export function listFiles(options: {
  q?: string;
  limit?: number;
  cursor?: string;
  signal?: AbortSignal;
}): Promise<FileListResponse> {
  const params = new URLSearchParams();
  if (options.q) params.set('q', options.q);
  if (options.limit !== undefined) params.set('limit', String(options.limit));

  if (options.cursor) params.set('cursor', options.cursor);
  const query = params.toString();
  return request<FileListResponse>(`/api/files${query ? `?${query}` : ''}`, { signal: options.signal });
}

export function deleteFile(id: string): Promise<void> {
  return request<void>(`/api/files/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// Tokens

export function listTokens(): Promise<ApiToken[]> {
  return request<ApiToken[]>('/api/tokens');
}

export function createToken(name: string): Promise<CreatedToken> {
  return request<CreatedToken>('/api/tokens', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export function revokeToken(id: string): Promise<void> {
  return request<void>(`/api/tokens/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// Backup

export function backupStatus(): Promise<BackupStatus> {
  return request<BackupStatus>('/api/backup/status');
}

/** Trigger a backup immediately — useful for verifying cron without waiting. */
export function runBackup(): Promise<{
  bytes: number;
  sha256: string;
  finishedAt: number;
}> {
  return request('/api/backup/run', { method: 'POST' });
}

/** The download link is a plain navigation so the browser handles the file. */
export const BACKUP_DOWNLOAD_URL = '/api/backup/latest';

export function saveThumbnail(id: string, file: File): Promise<FileInfo> {
  const form = new FormData();
  form.append('file', file, file.name);
  return request(`/api/files/${encodeURIComponent(id)}/thumbnail`, { method: 'POST', body: form });
}
