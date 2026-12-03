// The wasm-bindgen exports generated from backend/src/lib.rs at build time.
export function initSync(input: { module: WebAssembly.Module }): unknown;
export function fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response>;
export function scheduled(event: ScheduledController, env: unknown, ctx: ExecutionContext): Promise<void>;
