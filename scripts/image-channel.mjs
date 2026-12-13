/** Only a stable package version can advance the stable container channel. */
import { readFileSync } from "node:fs";
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error("Expected a version with major, minor and patch numbers.");
}
console.log("tag=" + (version.split("+")[0].includes("-") ? "preview" : "latest"));
