# @zee-js/cli

Command-line tools for scaffolding **Zee** projects, inspecting routes, running a watch server with live route diffs, managing SQLite migrations and seeds, and checking `bun build --compile` compatibility.

## Install

```bash
npm install -D @zee-js/cli
```

## Quick Start

```bash
# Scaffold a new project (basic, modular, or api)
npx @zee-js/cli create my-api --template api

# Start the watch server with live route-change diffs
npx zee dev src/index.ts

# Print all registered routes and attached schemas
npx zee routes src/index.ts
```

## Commands

- `zee create <name>` (`create-zee`) — Generates a starter project (`basic`, `modular`, or `api`).
- `zee dev <entry>` — Watches files, restarts on changes, and prints added (`+`), removed (`-`), or modified (`~`) routes.
- `zee routes <entry>` — Prints the compiled route table (`METHOD`, `PATH`, `SCHEMAS`, `SUMMARY`).
- `zee db <action>` — Runs `migrate:create`, `migrate:up`, `migrate:down`, `migrate:status`, `seed:create`, and `seed:run`.
- `zee check-compile <entry>` — Scans the module graph and verifies standalone binary compilation with `bun build --compile`.

## License

MIT
