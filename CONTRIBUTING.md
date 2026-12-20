# Contributing to Altair

Thank you for your interest in contributing to the Altair ecosystem!

## Development Workflow

1. Fork the repository and create a feature branch.
2. Copy `.env.example` to `.env` for local testing—never commit `.env` or any real credentials/IDs.
3. Run all offline test suites before opening a pull request:
   ```bash
   npm test
   cd altair-launcher && node --test tests/botEnv.test.cjs tests/locales.test.cjs tests/usageMetrics.test.cjs
   cd ../d2d-client && node --test tests/d2dClient.test.cjs tests/otaUpdate.test.cjs tests/planeIsolation.test.cjs tests/teamHubRbac.test.cjs
   ```

## Adding a New Slash Command

1. Create `src/commands/<yourCommand>.js` exporting `{ data, execute(interaction, deps) }` (plus optional `autocomplete`).
2. For AI-backed commands, wrap execution with `runLlmInteraction(interaction, { label, buildRequest })` so rate limiting, `deferReply`, error handling, and interactive buttons are handled automatically.
3. Register the module in `src/commands/index.js`. Command deployment, routing, and definition tests pick it up automatically.

To add a new design task channel command, add a single entry to `TASK_SPECS` in `src/commands/tasks.js` and `TASK_PROMPTS` in `src/prompts/task-prompts.js`.

## Pre-Commit Checklist

- [ ] No real tokens, API keys, webhooks, IP addresses, or personal Discord IDs in code, configs, docs, or tests.
- [ ] All unit and integration tests pass (`npm test`, launcher tests, and `d2d-client` tests).
- [ ] New environment variables are documented in `.env.example` and `README.md`.
