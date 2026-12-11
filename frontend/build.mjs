// Bundle the browser app. MeshJS pulls in a few Node builtins (crypto,
// events, stream) through its transaction stack, so polyfill those for the
// browser; everything else is plain ESM.
import { build } from "esbuild";
import { polyfillNode } from "esbuild-plugin-polyfill-node";

await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "iife",
  platform: "browser",
  outfile: "public/bundle.js",
  logLevel: "warning",
  minify: true,
  define: { global: "globalThis" },
  plugins: [polyfillNode({ polyfills: { crypto: true, events: true, stream: true } })],
});
console.log("Bundled public/bundle.js");
