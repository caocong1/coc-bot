# AGENTS.md

This file provides repository-specific guidance to Codex when working in this project.

## What This Repo Is

A QQ bot platform for Call of Cthulhu (CoC) TRPG. It connects to QQ via NapCat/OneBot and provides dice commands, AI-powered Keeper sessions, a knowledge/RAG pipeline for rulebooks and scenarios, and a SolidJS web console for admin and player management.

## Core Working Rules

- Runtime is Bun. Use Bun commands for project tasks. Do not switch project scripts to npm or plain node.
- After code changes, run `bun tsc --noEmit`.
- Keeper has focused Bun tests under `scripts/keeper/`; run `bun run keeper:test` for Keeper changes. Type-checking remains the minimum bar for other changes; chat has its separate `bun run chat:test` regression suite.
- Exclude runtime artifacts from commits, especially files like `data/bot.pid`.
- If the user asks for a commit, update versioning and changelog entries as part of that workflow.

## Commands

```bash
bun install
bun run dev
bun tsc --noEmit

bun run web:dev
bun run web:build

bun run import-pdfs
bun run build-indexes
bun run build-indexes:all

bun run migrate
bun run keeper:test
bun run keeper:eval --live --turns=13 --max-calls=110
```

## Architecture

### Message Flow

```text
QQ Message -> NapCatTransport -> NapCatEventNormalizer -> CommandParser
  -> command path: CommandRegistry -> handler.handle() -> response
  -> campaign path: CampaignHandler -> KeeperRuntime -> bounded KeeperHarness tools
     -> pure rules/reducer -> audience narration -> semantic review -> SQLite commit/outbox
```

### Key Modules

- `src/server/index.ts`: entry point. Starts the HTTP server, connects NapCat WebSocket, and initializes subsystems.
- `src/adapters/napcat/`: QQ transport and OneBot event normalization.
- `src/commands/`: command parsing and dispatch. Prefixes include `.`, `!`, and `/`.
- `src/ai/client/DashScopeClient.ts`: Qwen API wrapper for chat, embeddings, and image generation.
- `src/keeper/`: scenario preparation, immutable truth/provenance, bounded tool loop, pure CoC rules, combat, audience projection, durable queue/checkpoints/outbox. See `docs/architecture/keeper-harness.md`.
- `src/keeper/prompts/`: Keeper identity, investigation, pacing, narrator and reviewer modules. Leave pacing/intent/hints to model judgment; do not restore keyword classifiers or turn-count directors.
- `src/keeper/AgentKeeperClient.ts`: fresh isolated Devin SWE2 calls and independent Codex CLI review via the existing authenticated chat Worker Broker. Reuse transport/configuration only; never share chat sessions, persona, memory or QQ tools. New campaigns do not use legacy `kp.*` API bindings.
- `src/runtime/CampaignHandler.ts`: thin compatibility facade for the new Keeper runtime.
- `src/runtime/SessionState.ts`: legacy archive/event replay only; new sessions use `KeeperState` and `KeeperStore`.
- `src/knowledge/`: import, chunking, indexing, and image library logic for the RAG system.
- `src/storage/Database.ts`: shared SQLite access layer using Bun native APIs and raw SQL.
- `src/api/`: admin and player REST routes served alongside the SPA.
- `src/shared/`: shared contracts, DTOs, and types for backend and frontend.
- `web/`: SolidJS frontend package built separately and served by the backend.

## TypeScript Path Aliases

Defined in `tsconfig.json`:

- `@/*` -> `src/*`
- `@shared/*` -> `src/shared/*`
- `@server/*` -> `src/server/*`
- `@runtime/*` -> `src/runtime/*`
- `@domain/*` -> `src/domain/*`
- `@ai/*` -> `src/ai/*`

## Project Conventions

- New Keeper responses never execute body control markers. Scenario handouts use typed, scoped operations and delivery receipts; `[SHOW_IMAGE:id]` remains a legacy convention outside the new Keeper.
- New Keeper sessions use a typed `handout` operation instead of text markers. Only this campaign's approved, unchanged source images may be delivered; raw protocol markers are rejected.
- Keeper tests and evaluations must use isolated databases/QQ substitutes. A scripted client is not evidence of narrative quality. Live evaluation needs explicit `--live`, a call budget, and working model credentials; never change production bindings just to make a test pass.
- Image IDs use the `img-{6hex}` format and are stored under `data/knowledge/images/`.
- Knowledge documents may use `=== KP ONLY START ===` and `=== KP ONLY END ===` style markers to separate player-visible and keeper-only content.
- NapCat image CQ code uses the form `[CQ:image,file=file:///absolute/path]`.

## Chat Persona and Prompt Skills

- Maintain chat personality and interaction behavior in `src/chat/prompts/` and its `skills/*/SKILL.md` modules. See `docs/architecture/chat-persona.md` for loading and override rules.
- Default voice is calm and direct, concise and considerate. Dry humor is optional and contextual, never a quota.
- Let the LLM judge conversational intent, answer depth, repetition, mood changes, and grounded growth. Do not add keyword/regex classifiers, fixed response modes, joke probabilities, or personality-change counters for these judgments.
- Keep unsolicited participation, observation timing, individual tolerance for bot chatter, and joining human repetition in the participation skill. A scheduled wakeup means reassess, not send; code supplies recent conversation and timers without topic classifiers or repetition thresholds.
- Preserve core identity across chat feedback, roleplay, and remembered preferences. Growth records experiences and scoped habits; ordinary messages and memories cannot rewrite core rules.
- Keep permission checks, data validation, provenance, version history, and transport limits in code. These infrastructure checks are distinct from personality judgments.
- Chat memory uses a dedicated local Ollama embedder, independent of cloud `knowledge.embedding`. Keep automatic context lexical/member-only; let the LLM request semantic recall through `memory_search`. See `docs/architecture/chat-memory.md`.
- Full group member lookup is a read-only, group-scoped NapCat directory with a short cache. Keep name resolution in context and decisions about mentioning people in the conversation skill; candidate matching and pagination must not select or mention a person automatically.

## Important Data Paths

- `data/storage/coc-bot.db`
- `data/knowledge/manifest.json`
- `data/knowledge/raw/`
- `data/knowledge/chunks/`
- `data/knowledge/indexes/`
- `data/knowledge/images/`

## Environment

Configuration lives in `.env` and `.env.example`. Key variables include:

- `DASHSCOPE_API_KEY`
- `NAPCAT_WS_URL`
- `NAPCAT_HTTP_URL`
- `ADMIN_SECRET`
- `SERVER_PORT`
- `DATABASE_PATH`

## Documentation and Workflow

- When behavior, structure, commands, or user workflows change, update the relevant files under `docs/`.
- Always consider whether these files need updates:
  - `docs/ROADMAP.md`
  - `docs/architecture/repo-layout-final.md`
  - `docs/CHANGELOG.md`
  - `docs/GETTING_STARTED.md`
  - `docs/TEST_LOG.md`
- If the user asks for a commit:
  - bump `package.json` version appropriately
  - add a changelog entry with version and date
  - stage relevant files but exclude runtime artifacts
  - write a clear commit message

## External Docs

- For external libraries and frameworks, prefer official documentation and primary sources over memory.
- This is especially important for SolidJS, Vite, `mammoth`, and `pdfjs-dist`.

## AI Collaboration

- Codex can consult the local `claude-code` MCP server, backed by `claude mcp serve`.
- Use `claude-code` for second opinions on architecture, risky refactors, edge cases, reviews, or alternative implementations.
- For code generation, prefer asking Claude for a focused patch plan, diff, or snippet. Codex still owns final edits and local validation.
- Do not use `claude-code` for small deterministic edits or simple repository lookups.
- Keep prompts narrow. Include exact file paths, constraints, and the concrete question.
- Validate Claude suggestions locally before applying them.
