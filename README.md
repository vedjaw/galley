# Galley

A collaborative LaTeX editor with a built-in **MCP server**, so AI assistants such as Claude Code, Gemini CLI or OpenAI's Codex can edit your documents directly. You stay in control: each change an assistant makes arrives as a suggestion that you accept or reject, hunk by hunk, inside the editor. No assistant has to operate a browser.

```
Claude Code ──MCP (edit_file, compile, …)──▶ Galley ──live suggestion──▶ your editor
     ▲                                                                       │
     └──────────── get_review_status: accepted / rejected + note ◀── you review each hunk
```

## What it does

- **Editor**: CodeMirror 6 with LaTeX highlighting, `\` command, environment, `\ref` and `\cite` completion, and live multi-user editing over Yjs (Hocuspocus) with named cursors.
- **Compiling**: latexmk with pdfLaTeX, XeLaTeX or LuaLaTeX, plus BibTeX/Biber. The PDF preview uses pdf.js and keeps your scroll position. The compile log links each error to its line. Click anywhere in the PDF to jump to that spot in the source, or click a line in the editor to highlight it in the PDF (SyncTeX). Intermediate files are cached, so rebuilds take a fraction of a second.
- **Projects**: templates (article, Beamer, blank), `.zip` import (for example an Overleaf "Download source" archive) and export, folders, uploads by drag and drop, and a selectable main file.
- **Sharing**: the owner adds people by email as *editor* or *viewer*. People without an account get an invite link. The owner can change or revoke access at any time, and the change applies at once to anyone who has the project open.
- **Comments**: select text and click **Comment** (or press ⌘⌥M / Ctrl+Alt+M) to start a thread on it. The highlight follows the text as people edit around it. Threads have replies and can be resolved and reopened. Claude Code can read, add, answer and resolve comments too.
- **Claude Code over MCP**: personal API tokens; tools to read, search, edit, create and delete files, compile and report errors, and check review status; per-hunk review in the browser; and an audit trail of every AI change. An accepted change can be **revoked** later (Galley undoes it in the file and keeps edits made since), and a rejected or revoked one can be **reopened** and accepted after all, from **Suggestions → Recent activity**.

## Quick start (local)

Requirements: Node.js 22.18 or newer, and TeX Live with `latexmk` on your `PATH` (MacTeX on macOS, `texlive-full` on Linux). You can also use the Docker image, which includes TeX Live.

```bash
npm install
npm run dev
```

Open <http://localhost:3000> and create an account. The first account is always allowed. Then create a project. Data is stored in `./data` in an embedded Postgres (PGlite); set `DATA_DIR` in a `.env` file to keep it elsewhere (for example outside a cloud-synced folder), or `DATABASE_URL` to use a real Postgres instead.

## Connecting an AI assistant

Galley's MCP server works with any client that speaks MCP over HTTP and can send an `Authorization: Bearer` header. **Settings → Connect an AI assistant** shows the setup for Claude Code, Gemini CLI, Codex, Cursor and VS Code.

1. In Galley, open **Settings → Connect an AI assistant** and create a token. It acts as you, so the assistant gets your role in each project, and viewer access stays read-only.
2. Register the server once. For Claude Code or Gemini CLI, run one of these:

   ```bash
   claude mcp add --transport http --scope user galley http://localhost:3000/mcp --header "Authorization: Bearer <your-token>"
   gemini mcp add --scope user --transport http --header "Authorization: Bearer <your-token>" galley http://localhost:3000/mcp
   ```

   For Codex, add this to `~/.codex/config.toml`, and export `GALLEY_TOKEN=<your-token>` in your shell profile:

   ```toml
   [mcp_servers.galley]
   url = "http://localhost:3000/mcp"
   bearer_token_env_var = "GALLEY_TOKEN"
   ```

3. Ask the assistant, from any directory, things like *"In my Galley project Thesis, tighten the abstract and fix the compile errors."*

What happens next:

1. Claude calls `list_projects`, `read_file` and `search`, then `edit_file` (exact string replacement, the same semantics as its local Edit tool).
2. The edit appears **immediately** in everyone's open editor as a suggestion: a toast, a badge on the file, and a review bar.
3. You open the review, accept or reject each hunk (or tweak the text yourself), and apply. Galley merges the result with anything collaborators typed in the meantime.
4. Claude calls `get_review_status` and sees *accepted*, *accepted with changes* or *rejected* with your note. It can also run `compile` on a private test build that includes its pending changes, so it fixes LaTeX errors before you ever review.

Each project has an **AI edits** setting, chosen by its owner:

| Mode | Behaviour |
| --- | --- |
| Hold for review (default) | Changes are suggestions until an editor or the owner accepts them in Galley. To avoid approving twice, allow the tools in Claude Code with the permission rule `mcp__galley`. |
| Apply immediately | Changes land in the document live. Claude Code's own permission prompt, which shows `old_string`/`new_string`, is the approval. |

### MCP tools

| Tool | Purpose |
| --- | --- |
| `list_projects` | Projects you can access, with your role and AI-edit mode |
| `list_files` | Files in a project, marking your pending changes |
| `read_file` | File contents in `cat -n` format, including your pending changes (or `version: "live"`) |
| `search` | String or regex search across the project |
| `edit_file` | Exact `old_string` → `new_string` replacement (`replace_all` optional) |
| `write_file` / `delete_file` | Create, overwrite or delete a text file |
| `compile` | Build with LaTeX and report errors and warnings as `file:line` |
| `get_review_status` | Decisions on your changes (accepted, rejected, revoked); `wait_seconds` waits up to 50 s |
| `discard_change` | Withdraw your pending change to a file |
| `list_comments` | Comment threads with file:line, the quoted text and replies (open ones unless `include_resolved`) |
| `add_comment` | Attach a comment to an exact passage (`quote`, plus `occurrence` if it repeats) without changing the file |
| `reply_to_comment` / `resolve_comment` | Answer a thread, and resolve or reopen it |

The endpoint is stateless Streamable HTTP at `/mcp`, authenticated with `Authorization: Bearer glly_…`. A shared `.mcp.json` alternative is shown on the Settings page.

## Roles

| | Owner | Editor | Viewer |
| --- | :-: | :-: | :-: |
| Read files, compile, download | ✓ | ✓ | ✓ |
| Comment on text and reply; resolve threads they started | ✓ | ✓ | ✓ |
| Edit, upload, rename, delete files | ✓ | ✓ | |
| Accept, reject, revoke or reopen Claude's suggestions | ✓ | ✓ | |
| Resolve any comment thread | ✓ | ✓ | |
| Delete any comment (everyone can delete their own) | ✓ | | |
| Edit through MCP with their own token | ✓ | ✓ | |
| Change main file or compiler | ✓ | ✓ | |
| Add or remove people, change roles, AI-edit mode, rename, delete project | ✓ | | |

The server enforces every rule: REST routes, the MCP tools and the collaboration socket all check the role. A viewer's socket cannot change a document even if a modified client tries.

## Security model

- **Compiles.** latexmk runs with `-norc` (project `latexmkrc` files are rejected, since latexmk would execute them as Perl). TeX runs with restricted shell escape (TeX Live's allow-list), a clean environment with none of the server's variables, and a timeout, in a fresh directory per run.
- **Read isolation.** TeX can read any file its OS user can read; TeX Live 2026 made `openin_any` a no-op. The **Docker image** runs each compile as a throwaway uid, and keeps the app, the database and other projects unreadable to it. Running from source (`npm run dev` / `npm start`) runs TeX as your own user, so only collaborate with people you trust that way; the server prints a reminder at startup.
- **Accounts.** Passwords use scrypt. Sessions are HttpOnly SameSite cookies. API tokens are stored only as SHA-256 hashes. Writes require an `X-Requested-With` header against CSRF. Uploaded files are served with `Content-Security-Policy: sandbox`, and logins are rate limited.
- **Registration.** Anyone can sign up by default, and each new account proves its email address with an emailed code (without SMTP, the code goes to the server log). Set `REGISTRATION=invite` to let only people invited to a project sign up.

## Configuration

See [.env.example](.env.example) for every variable. The main ones:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Interface to listen on. `0.0.0.0` makes Galley reachable from other machines (the Docker image sets this) |
| `PUBLIC_URL` | request host | Origin used in review links handed to Claude |
| `DATABASE_URL` | none (PGlite in `DATA_DIR`) | Postgres connection string |
| `DATA_DIR` | `./data` | Embedded database location |
| `REGISTRATION` | `open` | `open` or `invite` |
| `COMPILE_TIMEOUT_MS` | `90000` | Per-compile time limit |
| `COMPILE_CONCURRENCY` | `2` | Simultaneous compiles |

## Hosting for free

See **[DEPLOY.md](DEPLOY.md)**. In short: an Oracle Cloud Always Free Arm VM (or a GCE e2-micro) running `docker compose up -d` with automatic HTTPS. Render's free tier plus Neon's free Postgres also works as a slow demo. On a shared server where you have no root, such as a university cluster, run it with rootless Podman and reach it through SSH tunnels.

## Development

```bash
npm test            # server: API, permissions, MCP review flow, live sockets, real LaTeX compiles
npm run typecheck   # server and web
npm run build       # web production bundle (served by `npm start`)
```

- `server/src`: Express API, Hocuspocus (Yjs) collaboration, compile sandbox, proposals (review queue) and the MCP server (`mcp/`). It runs directly with Node's TypeScript support, with no build step.
- `web/src`: the React app (Vite). `editor/` holds CodeMirror, pdf.js, the review dialog and the sharing UI.
