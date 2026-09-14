// Unified build script for the extension (desktop + web).
// Usage: node scripts/build.mjs [--watch] [--web-only] [--desktop-only]
//
// Desktop bundles prettier + @tagged-jsx/prettier-plugin so the published
// vsix needs no node_modules at runtime. Prettier's ESM code calls
// createRequire(import.meta.url), which cannot work in a CJS bundle; we
// define import.meta.url to a valid absolute file URL so createRequire
// succeeds (prettier only uses it to resolve modules relative to itself).
import esbuild from "esbuild";

const watch = process.argv.includes("--watch");
const webOnly = process.argv.includes("--web-only");
const desktopOnly = process.argv.includes("--desktop-only");

const IMPORT_META_URL_DEFINE = { "import.meta.url": '"file:///C:/"' };

const desktopOptions = {
  entryPoints: ["./src/extension.ts"],
  bundle: true,
  format: "cjs",
  outfile: "./dist/extension.js",
  external: ["vscode"],
  platform: "node",
  minify: true,
  define: IMPORT_META_URL_DEFINE,
  logLevel: "info",
};

const webOptions = {
  entryPoints: ["./src/extension.web.ts"],
  bundle: true,
  format: "cjs",
  outfile: "./dist/web/extension.js",
  external: ["vscode"],
  platform: "browser",
  minify: true,
  logLevel: "info",
};

if (watch) {
  const contexts = [];
  if (!webOnly) {
    contexts.push(await esbuild.context(desktopOptions));
  }
  if (!desktopOnly) {
    contexts.push(await esbuild.context(webOptions));
  }
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log("watching...");
} else {
  if (!webOnly) await esbuild.build(desktopOptions);
  if (!desktopOnly) await esbuild.build(webOptions);
}
