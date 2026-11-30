// Usage (from packages/plugins/plugin-cockpit): node qa/decide-harness/build.mjs <outDir>; then serve outDir and open /index.html?first=approval
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.resolve(here, "../..");
const out = path.resolve(process.argv[2] ?? "qa-out");
const esbuild = createRequire(path.join(pkg, "package.json"))("esbuild");
const nm = path.resolve(pkg, "../pib-plugin-ui/node_modules");
fs.mkdirSync(out, { recursive: true });
await esbuild.build({ entryPoints: [path.join(here, "harness.tsx")], bundle: true, outfile: path.join(out, "h.js"), format: "esm", jsx: "automatic", target: "es2022", define: { "process.env.NODE_ENV": '"development"' }, alias: { "@decide": path.join(pkg, "src/ui/decide.tsx"), react: `${nm}/react`, "react-dom": `${nm}/react-dom`, "lucide-react": `${nm}/lucide-react` }, nodePaths: [path.join(pkg, "node_modules")] });
const css = fs.readFileSync(path.resolve(pkg, "../../../ui/src/index.css"), "utf8");
const start = css.indexOf(":root {");
fs.writeFileSync(path.join(out, "host.css"), css.slice(start, css.indexOf("\n}", start) + 2));
fs.writeFileSync(path.join(out, "shot.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="700"><rect width="1200" height="700" fill="#e8eef7"/><text x="60" y="120" font-size="48" fill="#223">Screenshot on the task</text></svg>');
fs.writeFileSync(path.join(out, "index.html"), '<!doctype html><link rel=stylesheet href=host.css><body style="font-family:system-ui"><div id=root></div><script type=module src=h.js></script>');
