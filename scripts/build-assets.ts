import { build, context } from "esbuild";
import type { BuildOptions } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const isWatch = process.argv.includes("--watch");
const staticFiles = ["index.html", "login.html", "styles.css"];

async function buildFrontend() {
  const dist = `${root}/dist/assets`;
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  await Promise.all(staticFiles.map((file) => Bun.write(`${dist}/${file}`, Bun.file(`${root}/web/frontend/${file}`))));

  const themeOptions: BuildOptions = {
    absWorkingDir: root,
    entryPoints: [`${root}/web/frontend/src/theme-init.ts`],
    bundle: true,
    format: "iife",
    target: "es2020",
    outfile: `${dist}/theme-init.js`,
    minify: !isWatch,
    logLevel: "info",
  };
  const mainOptions: BuildOptions = {
    absWorkingDir: root,
    entryPoints: [`${root}/web/frontend/src/main.ts`],
    bundle: true,
    format: "esm",
    target: "es2022",
    outfile: `${dist}/main.js`,
    minify: !isWatch,
    sourcemap: isWatch ? "inline" : false,
    logLevel: "info",
  };
  if (isWatch) {
    const [mainCtx, themeCtx] = await Promise.all([context(mainOptions), context(themeOptions)]);
    await Promise.all([mainCtx.watch(), themeCtx.watch()]);
  } else {
    await Promise.all([build(mainOptions), build(themeOptions)]);
    await versionAssets(dist);
    await verifyLocalReferences(dist);
  }
}

async function versionAssets(dist: string) {
  const versioned = ["styles.css", "theme-init.js", "main.js"];
  const hashes = new Map<string, string>();
  for (const file of versioned) {
    const bytes = new Uint8Array(await Bun.file(`${dist}/${file}`).arrayBuffer());
    hashes.set(`/${file}`, createHash("sha256").update(bytes).digest("hex").slice(0, 8));
  }
  for (const page of staticFiles.filter((file) => file.endsWith(".html"))) {
    let html = await Bun.file(`${dist}/${page}`).text();
    for (const [assetPath, hash] of hashes) {
      html = html.replaceAll(`"${assetPath}"`, `"${assetPath}?v=${hash}"`);
    }
    await Bun.write(`${dist}/${page}`, html);
  }
}

async function verifyLocalReferences(dist: string) {
  for (const page of staticFiles.filter((file) => file.endsWith(".html"))) {
    const html = await Bun.file(`${dist}/${page}`).text();
    for (const [, ref] of html.matchAll(/(?:src|href)="(\/[^\/][^"]*)"/g)) {
      const path = ref!.split(/[?#]/)[0]!;
      if (path.startsWith("/api/")) continue;
      if (!(await Bun.file(`${dist}${path}`).exists())) {
        throw new Error(`Missing asset: ${page} -> ${ref}`);
      }
    }
  }
}

async function buildUserscript() {
  await build({
    absWorkingDir: root,
    entryPoints: [`${root}/web/userscript/image-uploader.user.ts`],
    bundle: true,
    format: "iife",
    target: "es2020",
    outfile: `${root}/web/userscript/image-uploader.user.js`,
    banner: { js: await Bun.file(`${root}/web/userscript/metadata.txt`).text() },
    minify: false,
    legalComments: "none",
    logLevel: "info",
  });
}

if (process.argv.includes("--userscript")) await buildUserscript();
else await buildFrontend();
