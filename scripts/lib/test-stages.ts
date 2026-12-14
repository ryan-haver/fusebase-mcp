export interface Stage {
  name: string;
  command: string;
  args: string[];
}

export const OFFLINE: Stage[] = [
  { name: "Typecheck (src, scripts, tests)", command: "npx", args: ["tsc", "-p", "tsconfig.check.json"] },
  { name: "Lint", command: "npx", args: ["eslint", ".", "--max-warnings=0"] },
  { name: "Build", command: "node", args: ["scripts/build.mjs"] },
  { name: "Unit tests", command: "npx", args: ["vitest", "run", "--config", "vitest.coverage.config.ts"] },
  { name: "Tool schema & README audit", command: "npx", args: ["tsx", "scripts/audit-tools.ts"] },
];

export const LIVE: Stage[] = [
  { name: "Direct token connection", command: "npx", args: ["tsx", "tests/live/token-direct-connection.ts"] },
  { name: "MCP protocol & page lifecycle", command: "npx", args: ["tsx", "tests/live/mcp-e2e.ts"] },
  { name: "Block model regression", command: "npx", args: ["tsx", "tests/live/block-regression.ts"] },
  { name: "Database engine", command: "npx", args: ["tsx", "tests/live/database-e2e.ts"] },
  { name: "Live data validation", command: "npx", args: ["tsx", "tests/live/data-validation.ts"] },
  { name: "Token vs cookie parity", command: "npx", args: ["tsx", "tests/live/token-parity.ts"] },
  // Last: everything the suites created must be gone.
  { name: "Leftover sweep", command: "npx", args: ["tsx", "tests/live/sweep-sandbox.ts"] },
];

export const FOCUSED: Stage[] = [
  { name: "Focused automation", command: "npx", args: ["tsx", "tests/live/automation-e2e.ts"] },
  { name: "Account preferences", command: "npx", args: ["tsx", "tests/live/account-e2e.ts", "--preferences"] },
  { name: "Authentication refresh", command: "npx", args: ["tsx", "tests/live/account-e2e.ts", "--refresh-auth"] },
  { name: "Agent execution", command: "npx", args: ["tsx", "tests/live/agent-e2e.ts", "--execute"] },
  { name: "Portal email lifecycle", command: "npx", args: ["tsx", "tests/live/portal-email-e2e.ts", "--send-email"] },
  { name: "Native Markdown", command: "npx", args: ["tsx", "tests/live/native-markdown-e2e.ts"] },
];
