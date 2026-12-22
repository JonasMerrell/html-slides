# HTML Slides

An HTML slide editor built for working with agents. Each deck is a folder of
plain HTML files. An agent writes and restructures them on disk, and you refine
them in a visual editor that live-reloads whenever the agent saves.

```bash
npm start                    # editor → http://127.0.0.1:4173   (no npm install needed)
node bin/slides.mjs help     # CLI used by agents (and you)
```

Requires Node 18+. Install Chrome or Chromium if you want `render`/`check`, which let an agent see its slides.
On a remote machine, forward the port with `ssh -L 4173:127.0.0.1:4173 host`, or start with `--host 0.0.0.0`.

## The loop

1. **Agent drafts.** In Claude Code (or any agent) in this folder:
   *"Make a 10-slide deck about X for Y."* `AGENTS.md` and the `html-slides` skill
   explain the file format and CLI. The agent scaffolds slides from layouts, writes the content,
   then runs `slides check` and `slides render --sheet` and looks at the PNGs to fix problems.
2. **You refine** in the editor:
   - click to select; drag to move; use the handles to resize; Shift locks the axis; Alt turns off snapping
     (moving and resizing snap to the slide's edges and centre and to other elements, with pink guides)
   - select several with ⇧click or by dragging a box from an empty part of the slide (or the grey area around it);
     move them together (mouse or arrow keys), align or distribute them from the inspector, duplicate or delete them
   - **Find** (⌘F / ⌘H) searches the text of every slide and replaces it (also `slides find` / `slides replace`)
   - double-click to rewrite text in place; Esc selects the parent element
   - add text boxes, images (or drop or paste images onto the slide) and LaTeX equations (rendered with KaTeX, offline)
   - use the inspector for font size, colour, alignment and classes, plus speaker notes, raw HTML and theme CSS
   - reorder slides by dragging thumbnails; ⌘Z / ⌘⇧Z undo and redo (agent edits are in the undo history too)
   - click animations: a slide with click builds gets a strip of snapshots (Start, Click 1, …; `[` `]`); **+** adds a
     new click, and elements you add on a snapshot (or **Assign to click K**) appear on that click
3. **You leave notes** pinned to elements ("make this punchier"). Then tell the agent
   *"address the open comments in deck X"*. It runs `slides comments`, edits the files and
   resolves each note with a reply, and you watch the slides update live. A resolved note has a
   **See change** button that shows the slide before and after, and every slide has a **History**
   (every save and agent edit is kept, with restore).
4. **Present / export.** **As presented** (or `V`) swaps the canvas for the current slide exactly as it will be
   presented: click through its animations with → / ←, embeds run live, timer and slide number filled in; **Note** works
   there too (click the slide to leave a note on that element at the click step shown); Esc returns to editing. **Present** opens a live presentation (arrow keys, `F` fullscreen,
   `N` speaker notes; the screen and computer are kept awake while a presentation or exported file is open; timeline items link to their chapter, double-click the slide number to jump to a slide).
   **P** opens a presenter view (current and next slide, notes, timer, clock) that stays in sync with the audience
   window, with a **Rehearse** mode that times every slide against its target (`slides target`, `slides rehearsals`).
   **Export** downloads one self-contained `.html` file or a **PDF** (one 16:9 page per slide; optionally a page per
   click step and speaker-notes pages; CLI: `slides pdf`).
5. **Several agents at once.** The **Agent** button has a "Join this deck" prompt. Each agent claims the slides it works
   on (`slides claim`, `slides add --as NAME`); the editor shows who is on which slide, and **Take over** gives a slide
   back to you. **Copy slides between decks:** ⌘C on the selected slide(s) (⌘/Ctrl-click or ⇧-click thumbnails to pick
   several), then ⌘V in another deck or the sidebar's **Paste** button; their images, embeds and figure scripts come too
   (CLI: `slides copy <from> <slide…> --to <deck>`).
6. **Figures from scripts.** An image can name the script that makes it (`data-source="scripts/plot.py"`). The editor
   marks it **stale** when the script or its data is newer than the image and re-runs it from the inspector;
   agents use `slides figures <deck> --refresh`.
7. **Folders.** Group decks on the home page: **New folder**, drag a deck onto a folder (or onto the breadcrumb to move
   it up), or use a deck's ⋯ menu → **Move to folder…**. Folders nest, can be renamed and moved, and deleting one moves
   its decks up a level. A folder is only `"folder"` in `deck.json`; decks stay in `decks/<deck>/` (CLI: `slides folders`, `slides folder`).
8. **Sync to a hosted copy.** If you also run the editor on a server that serves the slides MCP tools, put
   `{"name": "…", "url": "https://…/mcp", "token": "…"}` in `remote.local.json` (git-ignored) and a **Sync to …**
   button appears. It pushes the open deck one way: only files changed since the last sync, slides deleted here are
   removed there, and a file changed on the hosted copy since then is listed rather than overwritten
   (CLI: `slides sync <deck…> | --all [--dry-run] [--force]`). Slide history stays local; files over 40 MB are skipped.

## Layout

| Path | What |
|---|---|
| `decks/<deck>/slides/*.html` | one `<section class="slide">` per file, 1920×1080 |
| `decks/<deck>/deck.json` | title, theme, slide order |
| `decks/<deck>/theme.css` | the deck's own theme (copied from a template, edit freely) |
| `decks/<deck>/comments.json` | human ↔ agent notes |
| `decks/<deck>/claims.json` | which agent is working on which slide (`slides claims`) |
| `decks/<deck>/.history/<id>/` | earlier versions of each slide (last 50; not tracked by git) |
| `templates/layouts/` | slide layouts (title, agenda, bullets, two-col, cards, image-right, image-full, stats, quote, code, closing, blank). Add your own with **Save as layout** in the editor |
| `templates/themes/` | base themes: `clean`, `midnight`, `paper`, `mprime` (fonts and other theme assets live in `templates/themes/assets/` and are copied into a deck when the theme is applied) |
| `templates/layouts/<theme>/` | layouts that belong to one theme (e.g. `mprime`) and replace the general layouts with the same name |
| `core/slides.css` | the layout classes and utilities that every theme builds on |
| `vendor/katex/` | KaTeX (MIT) for equations: rendered into the slide on save, so slides only need its CSS and fonts |

Interactive pieces (sliders, live charts, three.js views) are **embeds**: self-contained pages under
`decks/<deck>/assets/embeds/` that show a static poster while editing and run live when presenting and in exports.
See "Interactive embeds" in `AGENTS.md` (`slides embed`, `slides poster`).

Because decks are just files, `git` gives you history, diffs and rollback for both your edits and the agent's.
