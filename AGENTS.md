# Working on Manglify

- Keep scope tied to the requested change.
- Keep all provider credentials in the trusted client context. Preserve source artwork on uncertain results. Never commit private pages, secrets, or raw provider logs.
- Verify changes with `pnpm typecheck`, `pnpm lint`, `pnpm build`, and `uv run --project services/ai-worker ruff check services/ai-worker`.
