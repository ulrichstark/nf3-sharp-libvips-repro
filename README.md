# nf3 drops `@img/sharp-libvips-*` during trace → `sharp` fails with `ERR_DLOPEN_FAILED`

Minimal reproduction for an [`unjs/nf3`](https://github.com/unjs/nf3) bug: `traceNodeModules`
silently omits the platform-specific libvips package that `sharp`'s native addon links
against at `dlopen` time, so the traced output cannot load `sharp` at runtime.

This surfaces to end users through Nitro / TanStack Start production builds (`vite build`
→ `.output/server`), where any route using `sharp` throws:

```
Could not load the "sharp" module using the darwin-arm64 runtime
ERR_DLOPEN_FAILED: ... Library not loaded: @rpath/libvips-cpp.8.18.3.dylib
```

## Versions

- `nf3@0.3.17` (latest published; `main` is also affected — see below)
- `sharp@0.35.1` → `@img/sharp-libvips-*@1.3.0`
- Reproduced on `darwin-arm64`; the cause is **not** platform-specific (all
  `@img/sharp-libvips-*@1.3.0` packages ship the same `exports` map).

## Run

```sh
npm install
npm run repro   # exits 1 and prints "BUG REPRODUCED"
```

### Expected

`@img/sharp-libvips-<platform>` is copied into the trace output (its
`lib/libvips-cpp.*.dylib` / `.so` is what the addon loads), so `sharp` works.

### Actual

```
Installed @img packages: colour, sharp-darwin-arm64, sharp-libvips-darwin-arm64
Traced    @img packages: colour, sharp-darwin-arm64

Resolving @img/sharp-libvips-darwin-arm64 from @img/sharp-darwin-arm64:
  /package.json -> undefined   <-- nf3 uses this
  /package      -> .../@img/sharp-libvips-darwin-arm64/package.json

[FAIL] BUG REPRODUCED: @img/sharp-libvips-* was not copied into the trace output.
```

## Root cause

`sharp`'s prebuilt addon `@img/sharp-darwin-arm64/lib/*.node` links
`libvips-cpp.*.dylib` via `@rpath`. That dylib lives in a **separate** package,
`@img/sharp-libvips-darwin-arm64`, reached only through the native binary — there
is no JS `import`/`require` edge to it, so `@vercel/nft` never traces it.

nf3 has a fallback for exactly this case: after tracing, it walks each package's
`optionalDependencies` and full-copies any that weren't traced
([`src/trace.ts`](https://github.com/unjs/nf3/blob/main/src/trace.ts), the
"Auto-detect and full-trace optionalDependencies" block). `@img/sharp-darwin-arm64`
declares `@img/sharp-libvips-darwin-arm64` as an `optionalDependencies`, so this
fallback *should* pick it up.

It fails on how the package is located:

```ts
const resolved = resolveModulePath(depName + "/package.json", {
  try: true,
  from: versionEntry.path,
});
if (!resolved) continue; // <-- libvips bails here and is never copied
```

The `@img/sharp-libvips-*` packages publish a restrictive `exports` map:

```json
"exports": {
  "./lib": "./lib/index.js",
  "./package": "./package.json",
  "./versions": "./versions.json"
}
```

There is no `"./package.json"` entry (and no `"."`), so Node/`exsolve` correctly
refuses to resolve `@img/sharp-libvips-darwin-arm64/package.json`. The resolve
returns `undefined`, the `continue` fires, and the dylib package is silently
dropped from the output. The repro prints both resolutions side by side: `/package.json`
is `undefined` while `/package` (which also points at `package.json`) resolves fine.

### Why this regressed with `sharp@0.35`

The restrictive `exports` is not new (libvips has shipped it since `1.0.4`). What
changed is that older `sharp` reached the libvips package through its JS graph, so
`@vercel/nft` traced it directly and the broken `optionalDependencies` fallback never
mattered. With `sharp@0.35` the only reachable libvips reference is the native
`@rpath` link, so the optionalDependencies walk becomes the sole path — and it's broken.

## Suggested fix

Locate the optional dependency without assuming `<pkg>/package.json` is an exposed
subpath. Any of:

- resolve `depName + "/package"` as a fallback when `depName + "/package.json"` fails
  (the libvips packages, and many native packages, expose `./package`), or
- resolve the package root / directory rather than the `package.json` subpath
  (e.g. via the package's directory in `node_modules`), then read
  `join(dir, "package.json")` directly off disk — the same pattern already used a
  few lines earlier when building `pkgJSON` for traced packages.

## Workaround (downstream)

Until nf3 is fixed, copy the installed `@img/sharp-libvips-*` package(s) into the
server output after the build. With Nitro, a `compiled` hook works:

```ts
import { cp, readdir } from "node:fs/promises";
import { join } from "node:path";

nitro({
  hooks: {
    async compiled(nitro) {
      const imgDir = join(nitro.options.rootDir, "node_modules", "@img");
      const entries = await readdir(imgDir).catch(() => []);
      await Promise.all(
        entries
          .filter((name) => name.startsWith("sharp-libvips-"))
          .map((name) =>
            cp(
              join(imgDir, name),
              join(nitro.options.output.serverDir, "node_modules", "@img", name),
              { recursive: true },
            ),
          ),
      );
    },
  },
});
```
