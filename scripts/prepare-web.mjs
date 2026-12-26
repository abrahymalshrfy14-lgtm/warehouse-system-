import { mkdir, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const webDir = join(root, "..", "www");
const appFiles = ["index.html", "manifest.webmanifest", "icon.svg", "sw.js"];

await mkdir(webDir, { recursive: true });
await Promise.all(appFiles.map(file => copyFile(join(root, "..", file), join(webDir, file))));
