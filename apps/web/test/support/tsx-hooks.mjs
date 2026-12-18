// Node module hooks that let tests import pages the way Vite builds them, with
// only dependencies the project already has:
// - "@/..." resolves to src/... (vite.config.ts alias), trying .ts and .tsx;
// - extensionless relative imports inside src try .ts and .tsx;
// - .ts and .tsx files under src are compiled with TypeScript (react-jsx), and
//   import.meta.env is replaced with development values (no VITE_API_URL).
// Registered by test/support/registerTsx.ts.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const SRC_URL = new URL("../../src/", import.meta.url);
const SRC_PATH = fileURLToPath(SRC_URL);
const ENV = JSON.stringify({ DEV: true, PROD: false, MODE: "test" });

const HAS_EXTENSION = /\.[cm]?[jt]sx?$/;

// The file a Vite-style import names: as written when it has an extension,
// otherwise with .ts, .tsx or /index.ts(x) added. Null when none exists.
function withExtension(url) {
  const path = fileURLToPath(url);
  const candidates = HAS_EXTENSION.test(path)
    ? [path]
    : [`${path}.ts`, `${path}.tsx`, `${path}/index.ts`, `${path}/index.tsx`];
  const found = candidates.find((candidate) => existsSync(candidate));

  return found ? pathToFileURL(found).href : null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const found = withExtension(new URL(specifier.slice(2), SRC_URL));
    if (found) return { url: found, shortCircuit: true };
  }

  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    context.parentURL?.startsWith(SRC_URL.href) &&
    !HAS_EXTENSION.test(specifier)
  ) {
    const found = withExtension(new URL(specifier, context.parentURL));
    if (found) return { url: found, shortCircuit: true };
  }

  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && /\.tsx?$/.test(url) && fileURLToPath(url).startsWith(SRC_PATH)) {
    const source = (await readFile(new URL(url), "utf8")).replaceAll("import.meta.env", `(${ENV})`);
    const { outputText } = ts.transpileModule(source, {
      fileName: fileURLToPath(url),
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        verbatimModuleSyntax: true,
      },
    });

    return { format: "module", source: outputText, shortCircuit: true };
  }

  return nextLoad(url, context);
}
