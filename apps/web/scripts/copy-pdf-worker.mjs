import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pkgPath = require.resolve("pdfjs-dist/package.json");
const pkgDir = path.dirname(pkgPath);
const srcWorker = path.join(pkgDir, "build", "pdf.worker.min.mjs");
const publicDir = path.resolve(process.cwd(), "public");
const destWorker = path.join(publicDir, "pdf.worker.min.mjs");

fs.mkdirSync(publicDir, { recursive: true });
fs.copyFileSync(srcWorker, destWorker);
console.log(`[web] Copied pdf.worker.min.mjs -> ${destWorker}`);
