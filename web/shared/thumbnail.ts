/** Optional browser-generated preview; original bytes and links stay intact. */
const MAX_SIDE = 384;
const MIN_BLOB_BYTES = 24 * 1024;
const FULL_DECODE_MAX_BYTES = 512 * 1024;

export async function makeThumbnail(source: Blob | HTMLImageElement): Promise<File | null> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  let bitmap: ImageBitmap | undefined;
  try {
    if (source instanceof Blob) {
      if (source.type === 'image/svg+xml' || (source.size > 0 && source.size <= MIN_BLOB_BYTES)) {
        return null;
      }
      if (source.size <= FULL_DECODE_MAX_BYTES) {
        bitmap = await createImageBitmap(source);
        if (Math.max(bitmap.width, bitmap.height) <= MAX_SIDE) return null;
      } else {
        // Native resizing bounds decoded bitmap memory for large images.
        bitmap = await createImageBitmap(source, { resizeWidth: MAX_SIDE, resizeQuality: 'medium' });
      }
    } else {
      const width = source.naturalWidth;
      const height = source.naturalHeight;
      if (!width || !height || Math.max(width, height) <= MAX_SIDE) return null;
      const scale = MAX_SIDE / Math.max(width, height);
      bitmap = await createImageBitmap(source, {
        resizeWidth: Math.max(1, Math.round(width * scale)),
        resizeHeight: Math.max(1, Math.round(height * scale)),
        resizeQuality: 'medium',
      });
    }

    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.78));
    if (!blob || blob.size > 256 * 1024) return null;
    if (source instanceof Blob && source.size > 0 && blob.size >= source.size) return null;
    const extension = blob.type === 'image/webp' ? 'webp' : 'png';
    return new File([blob], `preview.${extension}`, { type: blob.type });
  } catch {
    // Unsupported image codecs or canvas limits must not prevent uploading.
    return null;
  } finally {
    bitmap?.close();
  }
}
