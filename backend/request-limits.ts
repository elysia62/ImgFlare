// Limit the actual incoming stream before multipart parsing can allocate files.
const UPLOAD_LIMIT = 50 * 1024 * 1024 + 512 * 1024;
const THUMBNAIL_LIMIT = 256 * 1024 + 64 * 1024;

// Bound multipart buffers in each isolate. Queued request bodies remain unread.
// Large original uploads and tiny thumbnail backfills use separate pools so
// background thumbnails cannot starve or stall behind 50 MiB uploads.
class Semaphore {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly maxActive: number;
  private readonly maxWaiting: number;
  constructor(maxActive: number, maxWaiting: number) {
    this.maxActive = maxActive;
    this.maxWaiting = maxWaiting;
  }
  async acquire(): Promise<boolean> {
    if (this.active < this.maxActive) { this.active += 1; return true; }
    if (this.waiting.length >= this.maxWaiting) return false;
    await new Promise<void>(resolve => this.waiting.push(resolve));
    return true;
  }
  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active = Math.max(0, this.active - 1);
  }
}

const uploadSlots = new Semaphore(1, 3);
const thumbnailSlots = new Semaphore(4, 8);

const tooLarge = () => Response.json({ success: false, error: "file_too_large" }, {
  status: 413, headers: { "Cache-Control": "no-store" },
});

export async function fetchWithLimit(
  request: Request,
  run: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  // Match the Rust router, which strips all leading slashes.
  const path = '/' + new URL(request.url).pathname.replace(/^\/+/, '');
  const isUpload = path === "/api/upload";
  const isThumbnail = !isUpload && /^\/api\/files\/[^/]+\/thumbnail$/.test(path);
  const limit = isUpload ? UPLOAD_LIMIT : isThumbnail ? THUMBNAIL_LIMIT : 0;
  if (request.method !== "POST" || !limit) return run(request);
  const length = request.headers.get("Content-Length");
  if (length && /^\d+$/.test(length) && Number(length) > limit) return tooLarge();
  if (!request.body) return run(request);
  const slots = isUpload ? uploadSlots : thumbnailSlots;
  if (!await slots.acquire()) return Response.json({ success: false, error: "upload_busy" }, {
    status: 429, headers: { "Retry-After": "2", "Cache-Control": "no-store" },
  });
  let received = 0;
  let exceeded = false;
  const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > limit) {
        exceeded = true;
        controller.error(new Error("file_too_large"));
      } else controller.enqueue(chunk);
    },
  }));
  try {
    // Node requires duplex for streamed request bodies; Workers accepts it too.
    const init: RequestInit & { duplex: "half" } = { body, duplex: "half" };
    const response = await run(new Request(request, init));
    return exceeded ? tooLarge() : response;
  } catch (error) {
    if (exceeded) return tooLarge();
    throw error;
  } finally {
    slots.release();
  }
}
