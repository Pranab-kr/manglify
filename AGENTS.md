# Working on Manglify

Read [PLAN.md](PLAN.md) for status and the requested phase checklist. [Architecture](docs/ARCHITECTURE.md) sets component ownership. [Contracts](docs/API_CONTRACTS.md) define the shared wire format. Follow the [test matrix](docs/TESTING.md) when reporting results.

- Keep scope tied to the requested change. The planned packages and scripts may not exist yet.
- When implementing a phase, add the failing behavior check first, run it, make the change and repeat the named gate. Record skipped device or model tests explicitly.
- Keep all provider credentials in the trusted client context. Preserve source artwork on uncertain results. Never put private pages, temporary patches, secrets or raw provider logs into fixtures or reports.
- Update the roadmap, relevant specs and dependent checklists together when a contract changes. Use relative Markdown links and keep phase status in the roadmap alone.
