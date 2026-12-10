# AGENTS.md

Guidance for coding agents changing this repository. To use the SDK in an app, read
[llms.txt](llms.txt) and the [mistlib-mcp-provider skill](skills/mistlib-mcp-provider/SKILL.md).

## Commands

```sh
npm ci
npm run build   # tsc -p tsconfig.build.json
npm run test    # all Vitest suites; also packs the tarball, so build first
```

`npm run test:quick` runs only the wire and MCP server suites. `npm run test:interop` needs Rust
and checks the Noise WASM against the native implementation. `npm run build:wasm` rebuilds
`noise-wasm/pkg`, which is checked in.

## Layout

- `src/wire`: envelope, canonical JSON, framing, Noise session, ticket and grant checks.
- `src/mcp`: `McpServer`, schema validation, tool risk, `confirmSummary`.
- `src/provider`: `createProvider`, pairing, storage, the `./mistseed` adapter and UI text helpers.
- `spec/*.md` and `vectors/`: the normative protocol. Change them together with the code.
- `examples/`: runnable examples, each with a test. `scripts/*.test.mjs`: package and docs checks.

## Keeping docs in step

- `README.md` is the reference. `README.ja.md` and `README.zh.md` must keep the same headings
  and code blocks (`scripts/readme-parity.test.mjs`); TypeScript snippets are type-checked
  (`scripts/readme-snippets.test.mjs`).
- `llms.txt` and `skills/*/SKILL.md` must name the version in `package.json`, and their links
  and named exports must exist (`scripts/agent-docs.test.mjs`). When you bump the version or
  add, rename or remove an export, update them, the README "Changes" list and the package test.
- The release workflow publishes `package.json`'s version from `main` when it is not yet on npm,
  so documentation on `main` describes the version that is, or is about to be, published.

## Rules

- Do not weaken the security defaults: writes need confirmation, definitions are bound by digest,
  schemas are restricted, and secrets stay in the browser's storage.
- Use obviously fake values in tests and examples.
