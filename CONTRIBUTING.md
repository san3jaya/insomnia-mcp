# Contributing to insomnia-mcp

Thank you for your interest in contributing! This document provides guidelines
and instructions for contributing to this project.

## Prerequisites

- [Node.js](https://nodejs.org/) v20 or later
- npm v10 or later
- [Insomnia](https://insomnia.rest/) installed locally (for testing MCP tools)

## Getting Started

1. Fork and clone the repository
2. Install dependencies:

   ```bash
   npm install
   ```

3. Start the development server:

   ```bash
   npm run dev
   ```

## Development Workflow

### Available Scripts

| Script              | Description                                    |
| ------------------- | ---------------------------------------------- |
| `npm run dev`       | Start dev server with hot reload               |
| `npm run build`     | Compile TypeScript                             |
| `npm run lint`      | Run ESLint                                     |
| `npm run lint:fix`  | Run ESLint with auto-fix                       |
| `npm run format`    | Format code with Prettier                      |
| `npm run typecheck` | Run TypeScript type checking                   |
| `npm run test`      | Run tests                                      |
| `npm run ci`        | Run all checks (typecheck, lint, format, test) |

### Code Style

This project enforces code quality through:

- **TypeScript** with strict mode enabled
- **ESLint** with strict TypeScript rules
- **Prettier** for consistent formatting
- **Husky + lint-staged** for pre-commit hooks

Your code will be automatically linted and formatted on commit via git hooks.

### Before Submitting a PR

Run the full CI check locally to make sure everything passes:

```bash
npm run ci
```

### Pull Request Process

1. Create a feature branch from `main`
2. Make your changes with clear, descriptive commits
3. Ensure `npm run ci` passes locally
4. Open a pull request with a clear description of the changes
5. Wait for CI checks to pass and a maintainer review

## Testing

Tests live in `src/__tests__/` and are picked up automatically by vitest via
the `src/**/*.test.ts` glob.

### Running tests

```bash
npm test          # run the full suite once
npm run typecheck # TypeScript type check (no emit)
npm run lint      # ESLint
npm run ci        # typecheck + lint + format + test (all at once)
```

### Test files

| File                     | What it covers                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `security.test.ts`       | `validateFilePath` (34 cases: blocked dirs, path traversal, base confinement) and `warnIfPrivateUrl` (16 cases: RFC-1918, loopback, metadata endpoints, safe public URLs)            |
| `http-transport.test.ts` | Integration tests spinning up a real HTTP server on an ephemeral port: timing-safe auth, CORS allowlist logic, per-IP rate limiter, health endpoint (no auth required), 404 handling |
| `scripting.test.ts`      | Worker sandbox: pre-request and post-response execution, environment mutation, sandbox isolation (`require` and `import()` are blocked), 2-second hard timeout                       |
| `state.test.ts`          | `writeState` sets `chmod 0o600`, atomic `.tmp` → rename pattern, read/write round-trip, token cache expiry logic, response history capped at 10 entries (newest-first)               |
| `insomnia-db.test.ts`    | `doc.type` sanitization prevents path traversal, `upsertDoc`/`getDoc` round-trip, `deleteDoc`, `generateId` uniqueness, `getInsomniaDbPath` platform detection                       |
| `template.test.ts`       | `{{ variable }}` recursive rendering, JSON path extraction                                                                                                                           |

### Writing new tests

- Use [vitest](https://vitest.dev/) — `describe` / `it` / `expect` only; no extra setup needed.
- Import only the symbols you use; unused imports from vitest cause lint errors
  (`@typescript-eslint/no-unused-vars`).
- For tests that write to disk, use `os.tmpdir()` + a unique subdirectory and
  clean up in an `afterAll` block.
- For HTTP tests, bind on port `0` (OS assigns an ephemeral port) and read the
  actual port from `handle.port` after `startHttpServer` resolves.

---

Open an issue with:

- A clear and descriptive title
- Steps to reproduce the problem
- Expected vs actual behavior
- Your environment (Node.js version, OS, Insomnia version)

## Suggesting Features

Open an issue describing:

- The problem you're trying to solve
- Your proposed solution
- Any alternatives you've considered
