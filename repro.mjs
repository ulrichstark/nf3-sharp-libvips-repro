// Reproduces: nf3's `traceNodeModules` silently drops the platform-specific
// libvips package (`@img/sharp-libvips-<platform>`) that sharp's native addon
// links against at dlopen time via @rpath. Without it, the traced output throws
// `ERR_DLOPEN_FAILED: Library not loaded: @rpath/libvips-cpp.*.dylib` at runtime.
//
// Root cause: nf3 walks each traced package's `optionalDependencies` and locates
// the dep via `resolveModulePath(dep + "/package.json", ...)`. The libvips
// packages publish a restrictive `exports` map that exposes `./package`,
// `./lib`, `./versions` but NOT `./package.json`, so resolution returns
// undefined, nf3 hits `if (!resolved) continue`, and the dylib is never copied.

import { resolveModulePath } from "exsolve";
import { traceNodeModules } from "nf3";
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = dirname(fileURLToPath(import.meta.url));
const outDir = join(rootDir, "trace-output");
const imgSrcDir = join(rootDir, "node_modules", "@img");

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const installedImg = await readdir(imgSrcDir).catch(() => []);
// The platform addon package, e.g. `sharp-darwin-arm64` / `sharp-linux-x64`
// (everything under @img that isn't the libvips runtime or @img/colour).
const addonPkgs = installedImg.filter(
  (name) => name.startsWith("sharp-") && !name.startsWith("sharp-libvips-"),
);
const libvipsName = installedImg.find((name) =>
  name.startsWith("sharp-libvips-"),
);

// Mirror what Nitro feeds the tracer: sharp's JS entry plus the resolved
// platform-specific native addon (.node). nf3/@vercel/nft do not follow the
// addon's dlopen-time @rpath reference to the libvips dylib, so libvips can
// only enter the output via nf3's optionalDependencies walk.
const input = [
  resolveModulePath("sharp", { try: true, from: rootDir }),
  ...addonPkgs.map((name) =>
    resolveModulePath(`@img/${name}/sharp.node`, { try: true, from: rootDir }),
  ),
].filter(Boolean);

console.log("Trace inputs:");
for (const file of input) console.log("  -", file);

await traceNodeModules(input, { rootDir, outDir });

const imgOutDir = join(outDir, "node_modules", "@img");
const tracedImg = await readdir(imgOutDir).catch(() => []);
const tracedLibvips = tracedImg.filter((name) =>
  name.startsWith("sharp-libvips-"),
);

console.log("\nInstalled @img packages:", installedImg.join(", ") || "(none)");
console.log("Traced    @img packages:", tracedImg.join(", ") || "(none)");

// Smoking gun: the two resolutions nf3 could use, side by side.
if (libvipsName && addonPkgs.length > 0) {
  const from = join(imgSrcDir, addonPkgs[0]);
  const asJson = resolveModulePath(`@img/${libvipsName}/package.json`, {
    try: true,
    from,
  });
  const asPackage = resolveModulePath(`@img/${libvipsName}/package`, {
    try: true,
    from,
  });
  console.log(`\nResolving @img/${libvipsName} from @img/${addonPkgs[0]}:`);
  console.log("  /package.json ->", asJson ?? "undefined   <-- nf3 uses this");
  console.log("  /package      ->", asPackage ?? "undefined");
}

if (tracedLibvips.length === 0) {
  console.error(
    "\n[FAIL] BUG REPRODUCED: @img/sharp-libvips-* was not copied into the trace output.",
  );
  console.error(
    "       sharp will fail at runtime with ERR_DLOPEN_FAILED (Library not loaded:",
  );
  console.error("       @rpath/libvips-cpp.*.dylib).");
  process.exit(1);
}

console.log("\n[OK] libvips present in output:", tracedLibvips.join(", "));
