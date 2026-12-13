import { readBoundedText } from "./response-body.js";
import { checkCancelled, requestTimeout } from "./request-context.js";
import { readFileSync } from "node:fs";
const metadata: { version: string; name: string; homepage: string } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const version = metadata.version;

function newerRelease(latest: string, installed: string): boolean {
  const current = installed.split("-", 1)[0].split(".").map(Number);
  const fields = latest.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (current[i] !== fields[i]) return fields[i] > current[i];
  return installed.includes("-");
}

export async function versionInfo(checkForUpdates: boolean) {
  const repository = metadata.homepage.split("#")[0];
  const info = { version, repository, update_command: "git pull --ff-only && npm ci && npm run build" };
  if (!checkForUpdates) return { ...info, checked: false, latest_version: null, update_available: null };
  try {
    const path = new URL(repository).pathname;
    const response = await fetch(`https://api.github.com/repos${path}/releases/latest`, {
      headers: { accept: "application/vnd.github+json" }, signal: requestTimeout(5000), redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error("No release metadata.");
    }
    const latest: unknown = JSON.parse(await readBoundedText(response, 256 * 1024));
    if (latest && typeof latest === "object" && "tag_name" in latest && typeof latest.tag_name === "string" &&
        /^v?\d+\.\d+\.\d+$/.test(latest.tag_name)) {
      const tag = latest.tag_name.replace(/^v/, "");
      return { ...info, checked: true, latest_version: tag, update_available: newerRelease(tag, version) };
    }
  } catch {
    checkCancelled();
  }
  return {
    ...info, checked: false, latest_version: null, update_available: null,
    note: "Could not verify a stable GitHub release. See the repository for updates.",
  };
}
