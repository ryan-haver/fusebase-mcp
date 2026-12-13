import { createdPageId } from "./gate-notes.js";
import type { FusebaseClient } from "./client.js";
import type { ContentBlock } from "./content-schema.js";
import { publicErrorMessage } from "./error-redaction.js";

interface AppPage {
  workspaceId: string;
  title: string;
  appUrl: string;
  description?: string;
  folderId?: string;
}

/** Both the CLI deploy script and the MCP tool must preserve the ID after a partial write. */
export async function createAppPage(client: FusebaseClient, { workspaceId, title, appUrl, description, folderId }: AppPage) {
  if (!client.getCookie()) {
    throw new Error("Embedding an app needs a session cookie for the Y.js editor. Run fusebase-auth or npm run auth to add a session.");
  }
  const blocks: ContentBlock[] = [];
  if (description) {
    const { markdownToSchema } = await import("./markdown-parser.js");
    blocks.push(...markdownToSchema(description));
  }
  blocks.push({ type: "remote-frame", src: appUrl, allowOverWidth: true });
  const { writeContentViaWebSocket } = await import("./yjs-ws-writer.js");
  const page = await client.createPage(workspaceId, title, folderId);
  const id = createdPageId(page, workspaceId);
  const result = await writeContentViaWebSocket(
    client.host, workspaceId, id, client.getCookie(), blocks, { replace: true },
  ).catch(error => ({ success: false, error: publicErrorMessage(error) }));

  return {
    id, title: page.title, appUrl, contentWritten: result.success,
    pageUrl: `https://${client.host}/space/${encodeURIComponent(workspaceId)}/page/${encodeURIComponent(id)}`,
    ...(result.success ? {} : {
      error: publicErrorMessage(result.error ?? "Write unconfirmed"),
      recovery: "Page created. Read it before retrying the content write. Do not create it again.",
    }),
  };
}
