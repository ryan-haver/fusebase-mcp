import { connectMcp, runSuite } from "./lib/harness.js";
import { nativeMarkdownOptions, verifyNativeMarkdown } from "./lib/native-markdown.js";
import { portalApi } from "./lib/portal-api.js";

runSuite("Native Markdown", async () => {
  const options = nativeMarkdownOptions(process.env);
  const admin = portalApi();
  const mcp = await connectMcp("native-markdown", { fullCatalog: true });
  try {
    await verifyNativeMarkdown(mcp, admin, options);
  } finally {
    await mcp.close();
  }
});
