# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on the [Security tab](https://github.com/ryan-haver/fusebase-mcp/security/advisories/new), not in public issues. Include:

- the affected version;
- how to reproduce it;
- the impact.

You'll get a reply within a week.

## Supported versions

Only the latest release receives security fixes.

## Deployment scope

The server acts with the FuseBase credentials it receives. Every caller of an HTTP instance shares that identity and its upstream permissions. Use a dedicated account, a separate instance per trust boundary and the smallest set of required tools. See [operations](docs/OPERATIONS.md) for exact settings.

- The HTTP transport binds to loopback by default. Any other bind needs a separate `MCP_AUTH_TOKEN` or [OAuth access](docs/OPERATIONS.md#oauth-access-for-managed-clients). OAuth checks the incoming caller and scopes. Workspace access remains shared. Use TLS at an ingress and keep tokens out of URLs, shell history and source control. Protect log and metric access.
- HTTP pins the profile and excludes local CLI actions, browser refresh, token management, arbitrary upstream calls, portal invitations, magic links, `attach_gate_file` and disk saves by default. Other writes remain available unless explicitly restricted. Prefer `FUSEBASE_READ_ONLY=true` or a fixed allowlist. Review downstream effects before enabling email, automation or SQL tools.
- Gate multipart uploads produce public files even on private pages. Use `attach_gate_file` only with content authorized for public access. Keep upload URLs and file references out of logs. Confirming publication in a tool call does not enforce organizational approval.
- `FUSEBASE_SECRET_KEY` or the local `data/.key` protects encrypted credentials. Limit access to both the keys and the data directory, including browser state, logs, caches, downloads and backups. See [1Password setup](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/1PASSWORD.md).
- Treat page text, task descriptions, files and other upstream content as untrusted input. Review every destructive action against the intended account and record IDs. A cancelled or interrupted write may already have taken effect.
- Review forms rely on the client presenting the real action and reporting a real decision. Keep authorization in your upstream account and server policy. Use [required review](docs/MCP-V2.md#reviews-and-form-input) for clients that support it.
- Protect task IDs, results, form state, subscription streams and trace metadata as workspace data. Keep them out of shared caches and proxy logs. Apply retention and redaction rules before enabling telemetry.
- Report issues with the hosted FuseBase service directly to FuseBase.
