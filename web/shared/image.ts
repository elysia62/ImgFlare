export const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif|bmp|ico|svg|jxl|heic|heif|tiff?)$/i;
const PASTED_IMAGE_NAME = new RegExp('^image' + IMAGE_EXT.source, 'i');

export async function sha256Hex(blob: Blob): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前页面不是 HTTPS，无法计算文件校验值');
  const digest = await subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function renamePastedImage(file: File): File {
  if (file.name && file.name !== 'blob' && !PASTED_IMAGE_NAME.test(file.name)) return file;
  const mime = (file.type.split(';')[0] ?? '').trim().toLowerCase();
  const type = mime.split('/')[1] || 'png';
  const ext = ({ jpeg: 'jpg', 'svg+xml': 'svg', 'x-icon': 'ico', 'vnd.microsoft.icon': 'ico' } as Record<string, string>)[type] ?? type;
  const iso = new Date().toISOString();
  const stamp = iso.replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const ms = iso.slice(20, 23);
  return new File([file], `pasted-${stamp}-${ms}.${ext}`, { type: file.type });
}
