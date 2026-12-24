#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const STAGING = `${ROOT}/.cache/worker`;
const OUT_DIR = `${ROOT}/dist/worker`;
const TOOLS = `${ROOT}/.cache/tools`;

const log = (msg: string) => console.log(`[build:worker] ${msg}`);

function fail(msg: string, hint?: string): never {
  console.error(`\n[build:worker] ${msg}`);
  if (hint) console.error(`[build:worker] ${hint}`);
  process.exit(1);
}

function requireRustTarget() {
  const ready = () => {
    const r = spawnSync("rustc", ["--print", "target-libdir", "--target", "wasm32-unknown-unknown"], {
      encoding: "utf8",
    });
    const dir = (r.stdout ?? "").trim();
    return r.status === 0 && dir.length > 0 && existsSync(dir);
  };
  if (ready()) return;

  log("installing Rust target wasm32-unknown-unknown…");
  const add = spawnSync("rustup", ["target", "add", "wasm32-unknown-unknown"], { stdio: "inherit" });
  if (add.status === 0 && ready()) return;

  fail(
    "Rust target wasm32-unknown-unknown is missing.",
    "Install Rust with rustup, then run `rustup target add wasm32-unknown-unknown`.",
  );
}

function pinnedWasmBindgenVersion() {
  const lock = readFileSync(`${ROOT}/Cargo.lock`, "utf8");
  for (const block of lock.split("[[package]]")) {
    if (/^name = "wasm-bindgen"$/m.test(block)) {
      return block.match(/^version = "([^"]+)"/m)?.[1] ?? null;
    }
  }
  return null;
}

function wasmBindgenTarget() {
  const key = `${process.platform}-${process.arch}`;
  const table: Record<string, string> = {
    "linux-x64": "x86_64-unknown-linux-musl",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "darwin-x64": "x86_64-apple-darwin",
    "darwin-arm64": "aarch64-apple-darwin",
  };
  return table[key] ?? null;
}

async function resolveWasmBindgen() {
  if (process.env.WASM_BINDGEN_BIN) return process.env.WASM_BINDGEN_BIN;

  const version = pinnedWasmBindgenVersion();
  if (!version) fail("could not read wasm-bindgen version from Cargo.lock");

  const candidate = `${process.env.CARGO_HOME ?? `${process.env.HOME}/.cargo`}/bin/wasm-bindgen`;
  if (existsSync(candidate)) {
    const got = spawnSync(candidate, ["--version"], { encoding: "utf8" }).stdout?.match(/(\d+\.\d+\.\d+)/)?.[1];
    if (got === version) return candidate;
  }

  const target = wasmBindgenTarget();
  if (!target) fail(`unsupported platform ${process.platform}-${process.arch} for wasm-bindgen`);

  const bin = `${TOOLS}/wasm-bindgen-${version}/wasm-bindgen`;
  if (existsSync(bin)) return bin;

  const asset = `wasm-bindgen-${version}-${target}.tar.gz`;
  const url = `https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${version}/${asset}`;
  log(`downloading wasm-bindgen ${version}…`);

  mkdirSync(`${TOOLS}/wasm-bindgen-${version}`, { recursive: true });
  const tarPath = `${TOOLS}/${asset}`;

  const res = await fetch(url);
  if (!res.ok) fail(`failed to download ${url} (HTTP ${res.status})`);
  writeFileSync(tarPath, Buffer.from(await res.arrayBuffer()));

  const untar = spawnSync("tar", ["xzf", tarPath, "-C", `${TOOLS}/wasm-bindgen-${version}`, "--strip-components=1"], {
    encoding: "utf8",
  });
  if (untar.status !== 0) fail(`failed to extract ${asset}: ${untar.stderr}`);

  rmSync(tarPath, { force: true });
  if (!existsSync(bin)) fail(`wasm-bindgen binary missing after extracting ${asset}`);
  chmodSync(bin, 0o755);
  const extracted = spawnSync(bin, ["--version"], { encoding: "utf8" }).stdout?.match(/(\d+\.\d+\.\d+)/)?.[1];
  if (extracted !== version) {
    rmSync(`${TOOLS}/wasm-bindgen-${version}`, { recursive: true, force: true });
    fail(`downloaded wasm-bindgen version mismatch: expected ${version}, got ${extracted ?? "unknown"}`);
  }
  return bin;
}

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (r.error) fail(`failed to run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} ${args.join(" ")} exited with ${r.status}`);
}

function cargoBuild() {
  log("compiling Rust to Wasm…");
  run("cargo", ["build", "--locked", "--release", "--target", "wasm32-unknown-unknown"]);
}

function runWasmBindgen(bin: string) {
  log("running wasm-bindgen…");
  rmSync(STAGING, { recursive: true, force: true });
  mkdirSync(STAGING, { recursive: true });

  const metadata = spawnSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version=1"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (metadata.error || metadata.status !== 0) {
    fail(`could not resolve Cargo output directory: ${metadata.error?.message ?? metadata.stderr}`);
  }
  const output: unknown = JSON.parse(metadata.stdout);
  if (!output || typeof output !== "object" || !("target_directory" in output) || typeof output.target_directory !== "string") {
    fail("cargo metadata did not return a target directory");
  }
  const targetDir = output.target_directory;
  const wasm = `${targetDir}/wasm32-unknown-unknown/release/imgflare.wasm`;
  if (!existsSync(wasm)) fail(`expected ${wasm} to exist after cargo build`);

  run(bin, ["--target", "web", "--no-typescript", "--out-name", "index", "--out-dir", STAGING, wasm]);
}

function writeShim() {
  writeFileSync(`${STAGING}/worker-shim.ts`, readFileSync(`${ROOT}/backend/entry.ts`));
  writeFileSync(`${STAGING}/request-limits.ts`, readFileSync(`${ROOT}/backend/request-limits.ts`));
}

async function bundle() {
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });
  await build({
    entryPoints: [`${STAGING}/worker-shim.ts`],
    bundle: true,
    format: "esm",
    target: "es2022",
    outfile: `${OUT_DIR}/shim.mjs`,
    external: ["*.wasm", "cloudflare:workers"],
  });
  publishWasm();
}

function publishWasm() {
  const generated = `${STAGING}/index_bg.wasm`;
  if (!existsSync(generated)) fail("wasm-bindgen produced no index_bg.wasm");
  writeFileSync(`${OUT_DIR}/index_bg.wasm`, readFileSync(generated));
}

async function main() {
  requireRustTarget();
  const wasmBindgen = await resolveWasmBindgen();

  cargoBuild();
  runWasmBindgen(wasmBindgen);
  writeShim();
  await bundle();

  rmSync(STAGING, { recursive: true, force: true });

  const size = statSync(`${OUT_DIR}/index_bg.wasm`).size;
  const shim = statSync(`${OUT_DIR}/shim.mjs`).size;
  log(`done — index_bg.wasm ${(size / 1024).toFixed(0)} KB, shim.mjs ${(shim / 1024).toFixed(0)} KB`);
  log(`entry point: dist/worker/shim.mjs`);
}

await main();
