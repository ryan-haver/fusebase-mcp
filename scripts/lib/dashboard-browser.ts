import { chromium, type Browser } from "playwright";
import type { ReleaseManifest } from "./deployment-verification.js";

/** Open before publication so missing Chromium fails the local checks first. */
export async function openVerificationBrowser(): Promise<Browser> {
  return chromium.launch({ headless: true });
}

export async function verifyDashboardBrowser(browser: Browser, url: string, release: ReleaseManifest): Promise<void> {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const app = page.getByTestId("dashboard");
  const revision = async () => {
    if (await app.getAttribute("data-source-hash") !== release.sourceHash ||
        await app.getAttribute("data-commit") !== release.commit ||
        await app.getAttribute("data-run-id") !== release.evidenceRunId) {
      throw new Error("Rendered revision or test run does not match this release");
    }
  };
  try {
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    if (!response?.ok() || new URL(page.url()).origin !== new URL(url).origin) {
      throw new Error(`Dashboard returned HTTP ${response?.status() ?? "no response"} or redirected to another origin`);
    }
    await page.getByRole("heading", { name: "Project overview", level: 1 }).waitFor();
    await revision();
    if (await page.getByTestId("validation-status").innerText() !== "Checks passed") {
      throw new Error("Dashboard does not show the passing release selection");
    }
    await page.getByRole("link", { name: "View results" }).click();
    await page.getByRole("heading", { name: "Stage results", exact: true }).waitFor();
    await page.getByText("Unit tests", { exact: true }).waitFor();
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(new URL("/tools?tool=get_page_content", url).href);
    await page.getByRole("dialog").getByText("get_page_content", { exact: true }).waitFor();
    await revision();
    if (errors.length) throw new Error("Dashboard browser errors: " + errors.join(", "));
  } finally { await page.close(); }
}
