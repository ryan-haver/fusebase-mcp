import { describe, expect, it } from "vitest";
import { selectWorkspace } from "../../scripts/deploy-workspace-page.js";

const workspaces = [
  { workspaceId: "a1", title: "Project", color: "red", orgId: "org" },
  { workspaceId: "b2", title: "PROJECT", color: "yellow", orgId: "org" },
  { workspaceId: "c3", title: "QA Work", color: "blue", orgId: "org" },
];

describe("status dashboard destination", () => {
  it("prefers a precise ID or a unique exact workspace title", () => {
    expect(selectWorkspace(workspaces, "b2")).toBe(workspaces[1]);
    expect(selectWorkspace(workspaces, "  QA work ")).toBe(workspaces[2]);
  });

  it.each([undefined, "", "  ", "absent", "QA", "Project", "C3"])("refuses to guess for %j", target => {
    expect(() => selectWorkspace(workspaces, target)).toThrow(/workspace/i);
  });
});
