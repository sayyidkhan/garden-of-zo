# Garden of Zo

Garden's homepage, Sky Atlas, app/agent catalogue and private operations inventory. The public catalogue lists apps and agents; the private List also shows services, workflows, databases, backup evidence and findings.

This is the `GOZ | PLATFORM` app in `sayyidkhan/garden-of-zo`. Routing and connection infrastructure belong to the independent sibling checkout [`../zo-router`](../zo-router), repository `sayyidkhan/zo-router`.

## Development and maintenance

Install dependencies and run checks from this directory:

```sh
bun install --frozen-lockfile
bun test
bun run test:python
```

Run credential-free checks with shell startup disabled and a clean environment containing only required variables. Browser checks and feature-specific verification are documented in [Verification](docs/verification.md).

The managed `zo-platform` process service (`svc_YIhvL4JC_vw`) runs `bun server.ts` with `ROUTES_DIR=/home/workspace/Start/garden-of-zo/zo-router`. It serves two loopback listeners: public Garden on `127.0.0.1:8834`, private Garden on `127.0.0.1:8835`. Ports are configurable through `PLATFORM_PUBLIC_PORT` and `PLATFORM_PRIVATE_PORT`. Manage the runtime through Zo services; never expose these listeners directly.

For UI, inventory or catalogue changes, restart only `zo-platform`. Restart the affected gateway only for routing or transport changes. Existing gateway URLs, authentication and visibility must be preserved. See [Migration and recovery](docs/migration.md) for deployment details.

## Where to make changes

| Area | Source |
| --- | --- |
| Request handling and listener configuration | `server.ts`, `config.ts` |
| App descriptions, authors, artwork and Atlas layout | `catalogue.json`, `authors.json`, `assets/` |
| Homepage, List and Atlas | `view.ts`, `client/` |
| Private inventory and backup controls | `operations/` |
| Tests | `tests/unit/` for Bun, `tests/python/` for Python, `tests/*.browser.*` for browser checks |
| Ownership labels | `project-labels.ts`, [Project labels](docs/project-labels.md) |
| Forwarding and transports | `../zo-router` route manifests and runtime |

Read [AGENTS.md](AGENTS.md) and the relevant reference before changing behaviour. The platform reads router manifests through `ROUTES_DIR`; it never writes forwarding configuration or imports router runtime code.

## Reference docs

| Document | Read for |
| --- | --- |
| [Catalogue and interface](docs/interface.md) | Source ownership, labels, shared List controls, Atlas and protected UI behaviour |
| [Private inventory](docs/inventory.md) | Discovery boundaries, task snapshots, workflow evidence, findings and database presentation |
| [Database viewer](docs/database-viewer.md) | Read-only record access, filters, engine restrictions and request limits |
| [Database backups](docs/database-backups.md) | Eligibility, local verification, copy deletion, retention, schedules, owner reports and Drive redundancy |
| [File backups](docs/file-backups.md) | Workspace guidance ZIPs, daily checks, Drive verification and recovery |
| [Verification](docs/verification.md) | Browser commands and deployment checks |
| [Project labels](docs/project-labels.md) | Canonical category, sub-category and project mapping |
| [Migration and recovery](docs/migration.md) | Platform/router separation, deployment and protected rollback material |

## Safety boundaries

Public Garden must never serve private inventory, database records or private clients. Access is fixed by listener configuration; client headers, Host and query parameters cannot grant private access. Inventory collection remains read-only; explicit backup actions and the private read-only database viewer have separate restricted handlers.

Keep credentials, live databases, backup copies, private metadata and scratch output out of Git and public routes. Local backup presence alone does not establish verified recovery or cloud protection. Preserve Orin's explicit profile links, Runa's default, saved List state and legacy Operations redirects.
