// Node runs the TypeScript tests and Apps V2 modules directly.
// `apps@2.0.0-next.4` publishes raw TypeScript (including parameter properties)
// and Commentry's entrypoint imports skill markdown with `{ type: "text" }`.
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const appUrl = new URL("../integrations/executor/", import.meta.url).href;
const appNodeModulesUrl = new URL("node_modules/", appUrl).href;
const appsPkgUrl = new URL("node_modules/apps/", appUrl).href;
const testsUrl = new URL("./", import.meta.url).href;
const require = createRequire(new URL("index.ts", appUrl).href);
const esbuild = require("esbuild");

function isAppBareSpecifier(specifier) {
  return (
    specifier === "apps" ||
    specifier.startsWith("apps/") ||
    specifier === "effect" ||
    specifier.startsWith("effect/") ||
    specifier.startsWith("@effect/")
  );
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith(testsUrl) &&
      isAppBareSpecifier(specifier)
    ) {
      return nextResolve(specifier, {
        ...context,
        parentURL: new URL("index.ts", appUrl).href,
      });
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (
      url.startsWith("file://") &&
      (context.importAttributes?.type === "text" ||
        (url.startsWith(appUrl) && url.endsWith(".md")))
    ) {
      const text = readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        shortCircuit: true,
        source: `export default ${JSON.stringify(text)};`,
      };
    }
    if (
      url.startsWith(appUrl) &&
      url.endsWith(".ts") &&
      (url.startsWith(appsPkgUrl) || !url.startsWith(appNodeModulesUrl))
    ) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const transformed = esbuild.transformSync(source, {
        loader: "ts",
        format: "esm",
        target: "esnext",
        sourcefile: filePath,
      });
      return {
        format: "module",
        shortCircuit: true,
        source: transformed.code,
      };
    }
    return nextLoad(url, context);
  },
});
