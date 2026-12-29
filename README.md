<div align="center">

# PromptPort

**Export, import and find-and-replace voice-bot prompts as clean Markdown — right inside your voice-bot dashboard.**

Back up a bot in one click. Move a prompt between assistants or between platforms. Review every change before it touches the page.

![Version](https://img.shields.io/badge/version-7.7.8-1a1a1a)
![Chrome](https://img.shields.io/badge/Chrome-Manifest%20V3-1a1a1a)
![Privacy](https://img.shields.io/badge/data-never%20leaves%20your%20browser-1a1a1a)
![License](https://img.shields.io/badge/license-MIT-1a1a1a)

[Install](#install) · [Features](#features) · [Magic Port](#magic-port--move-the-whole-bot-not-just-the-prompt) · [Supported sites](#supported-sites) · [How it works](#how-it-works) · [FAQ](#faq)

</div>

<p align="center">
  <img src="docs/promptport-hero.png" alt="PromptPort 7: export in one click, review every change before import, undo anytime, find &amp; replace across the whole bot, and Magic Port to move a whole bot" width="100%">
</p>

---

## What's new in v7

- **Export many bots at once (7.5, 7.6):** on the bot list of either dashboard, click **Export** in the dock, click the bots you want (or Select all), then Confirm. Each bot is saved as its own Magic Port ZIP, with a report at the end. The bots are only read.
- **Create voicebot templates (7.2–7.7.8):** on the supported client panel, drop one or more Magic Port ZIPs on the dock. Each one is filled into "Create Voicebot Template" and saved. It starts from any page of the panel.
- **Dock on any border (7.7):** drag it to the left, top, bottom or right one. The window and messages open from its side.
- **Toolbar menu (7.4):** the tools are grouped under Prompts and Client Panel, each with its own switch.
- **New look (7.0):** a small dock with Export, Import and Find replaces the round button and the tabs. It starts at the middle of the right edge and stays where you put it. A click outside closes the window, and a review in progress is kept.
- **End Call on the 2-field dashboard (7.1.9, 7.1.10):** a typed `[END_CALL]` or `[END]`, also with a note after it such as `[END — no query check]`, is pasted as `[END CALL]`, the form that ends the call there. The 5-field dashboard keeps the text as typed.
- **Cleaner exports (7.1.7, 7.1.8):** exported files show the text as typed on the bot, without needless `\` signs.
- **Two versions at once (7.1):** only the latest one is used on a page.
- **Your switches carry over (7.1.2):** a new version starts with the ON/OFF choices of the one before.

<details>
<summary>What was new in v6</summary>

- **Import keys on several bots at once (6.1):** a post-call analysis keys import now keeps going in a background tab on both dashboards. Start it in each tab and move on. On the 2-field dashboard, a key that fails three times in the background waits until that tab is in front.
- **Faster on the 5-field dashboard (6.1):** the fixed waits between keys are gone.
- **More file types (6.1):** Import keys takes the `.json` from Export keys on its own, the same JSON saved as `.md` or `.txt`, or (5-field and 2-field dashboards, Import keys button only) a `.md` that holds only a table with `name` and `type` columns, besides `.zip` and `.csv`. A prompt file picked by mistake is not taken for keys.
- **Keys import presses Save (6.0):** also when the page already had unsaved changes; those are saved with it, and the result says so. If a key could not be added on such a page, Save is left to you.
- **Remove all with unsaved changes (6.0):** it still downloads a backup first and never presses Save.
- **Client analysis download (6.0):** on the 2-field dashboard's Call history, a Download button saves the open call's analysis as JSON, together with the call details (customer name and the call's variables). Treat the file as customer data.

</details>

<details>
<summary>What was new in v5</summary>

- **Toolbar switches (5.8):** click the PromptPort icon for one main ON/OFF switch and one switch per tool (Main Prompt, Post Call Analysis, Magic Port, Call recording). OFF by default; the icon shows an OFF badge while it is off.
- **Magic Port webhooks (5.9):** the 5-field greenbot callback is mapped to the 2-field voicebot webhook however it is written (http/https, any case, trailing "/", query kept). Duplicate addresses are added once.
- **End Call (5.9.3):** `@||end_call||` is pasted as `[END CALL]` anywhere other than the 5-field dashboard, with no double brackets.
- **Magic Port ZIPs on the 5-field dashboard (5.9.4–5.9.5):** the prompt inside is imported with the usual review and Undo, and a note says that nothing else is changed.
- **Clearer keys import (5.9.6):** if the keys can't be added, the results say so and why; "From:" names the right source.
- **Two tabs (5.5–5.9):** each tab keeps its own imports and progress; two tabs can't migrate onto the same bot, and Migrate stays ready for a retry.
- **Background tabs (5.5):** keys imports, Remove all and Replace keep going when you switch tabs.
- **Faster keys import (5.5–5.6):** keys are added grouped by type, with no fixed waits — about twice as fast.

</details>

Full details: [`extension/CHANGELOG.md`](extension/CHANGELOG.md).

---

## Why PromptPort?

A production voice bot lives in a handful of text boxes on a web dashboard: a first message, an objective, response guidelines, a conversation script, FAQs. Tens of thousands of characters of carefully tuned instructions, with no history, no diff, and no easy way to copy them anywhere else.

Prompt teams end up copy-pasting between tabs, losing formatting, breaking variable chips, and hoping nobody overwrote last week's fix.

**PromptPort turns those text boxes into files.** Export the whole bot as Markdown, keep it in Git, edit it in any editor, and import it back — with a line-by-line review, an automatic backup and one-click Undo.

---

## Supported sites

| Platform | Where it runs | What it reads and writes |
| --- | --- | --- |
| **5-field dashboard** | Assistant pages of the supported 5-field dashboard | 5 sections: First Message, Objective, Response Guidelines, Conversation Script, FAQs |
| **2-field dashboard** | Voice-agent pages of the supported 2-field dashboard (production and QA) — both the original tabbed layout and the redesigned sidebar layout, detected automatically | 2 prompt fields: First Message, Main Prompt. With Magic Port also: custom variables, language & voice, models, call settings, custom analysis, pre-call and on-call tools and event subscriptions |

Since v5, two optional tools also run on two more sites: **Post Call Analysis** keys export / import on the supported voice-bot template pages, and **Call recording** download on the supported calls pages. Since v7.2, **Create Voicebot Template** runs on the supported client panel (production and QA). The extension only activates on the sites listed in `manifest.json`. It has no access to any other page.

---

## Who it's for

- **Prompt engineers and conversation designers** who iterate on voice-bot prompts every day.
- **Collections, sales and support bot teams** running many bots that share the same building blocks.
- **Agencies and implementation teams** who set up the same bot for several clients or move bots between platforms.
- **Reviewers and QA** who want to see exactly what changed before a prompt goes live.
- **Team leads** who want prompts in version control instead of only on a dashboard.

---

## Features

### Export in one click
- **5-bucket ZIP** — one Markdown file per section: `1_First_Message.md`, `2_Objective.md`, `3_Response_Guidelines.md`, `4_Conversation_Flow.md`, `5_FAQs.md`.
- **2-bucket ZIP** — `1_First_Message.md` + `2_Main_Prompt.md`, with the four prompt sections under `# Objective`, `# Response Guidelines`, `# Conversation Flow` and `# FAQs` headings.
- Both formats work on both sites. The ZIP is named after your assistant, so backups never get mixed up.
- Formatting comes across faithfully: headings, bold, lists, numbered steps, tables, line breaks and Hindi / Devanagari text.
- **Variables stay variables.** Chips such as `@{{customer_name}}` export as text you can read and edit.

### Import safely
- Drop a **.zip** or a single **.md** file onto the panel.
- PromptPort recognises the format by itself — 5-bucket, 2-bucket, a single section, or a file with section headings — and maps it to the right fields.
- **You see the diff first.** Every field shows lines added and removed, with a "See changes" view. Fields that already match are skipped.
- Nothing is overwritten until you press **Confirm import**, and nothing is saved until **you** press Save on the page. (A post-call analysis keys file is different: it starts at once, adds only the missing keys and presses Save itself on the 5-field and 2-field dashboards.)
- `@{{variables}}` in your file become real variable chips in the editor.

### Undo anything
- An **automatic backup** is taken right before every prompt import.
- **Undo import** restores the exact previous content — even after you've switched tabs or closed the panel.
- If you edited a field after importing, PromptPort warns you before Undo replaces those edits.
- **Download backup** saves the "before" version as a ZIP.

### Move bots between platforms
- Import a **5-bucket export into a 2-field dashboard** and the four prompt sections are combined into Main Prompt under `#` headings.
- Import a **2-bucket file into a 5-field dashboard** and Main Prompt is split back into the four sections by its headings.
- Import only one section (for example, just FAQs) and only that part changes — on a 2-field dashboard, the other `#` sections inside Main Prompt are kept.

```mermaid
flowchart LR
    A[5-field dashboard<br/>5 sections] -- Export 5-bucket ZIP --> M[(Markdown files<br/>in Git / your editor)]
    M -- Import --> B[2-field dashboard<br/>First Message + Main Prompt]
    B -- Export 2-bucket ZIP --> M
    M -- Import --> A
```

### Magic Port — move the whole bot, not just the prompt

Everything above moves *prompt text*. **Magic Port** moves a bot's **configuration** as well: export a complete bot as a single ZIP — from a 5-field dashboard or from a 2-field dashboard — then import it into a bot on a 2-field dashboard.

| What moves | Notes |
| --- | --- |
| **Prompt** (First Message, Main Prompt) | Travels as the same Markdown buckets the normal export uses |
| **Custom variables** | Created on the destination. From a 5-field source (no types there) they arrive as `String`; from a 2-field source they keep their types |
| **Language & voice** | Primary and secondary language, mapped from locale codes to the destination's language names (`hi-IN` → Hindi). From a 2-field source, the voice and speaking speed too |
| **Models and call settings** | From a 2-field source: LLM and speech-to-text provider/model, and the call settings (switches, timings, voicemail) |
| **Custom analysis** | The system prompt plus the required keys, each with its type (`String` / `Number` / `Boolean` / `String[]`) |
| **Tools** | Pre-call and on-call API tools: method, URL, headers, query, path and body rows, including variables bound through the picker |
| **Event subscriptions** | Each webhook URL with its events |

**What it does *not* move**, by design or by platform limit:

- **Voice and speaking speed from a 5-field source** are not ported — only the languages. (From a 2-field source they are.)
- **Post-call tools cannot be migrated yet.** The destination dashboard shows *"Coming soon"* for that phase. Every skipped tool is listed by name on the results screen rather than silently dropped.
- **Analysis key defaults** can't be stored on the destination and are listed on the results screen.
- **Non-API tools** — callback-schedule, calendar, form, quick-reply and WhatsApp widgets — have no equivalent on the destination and are reported as out of scope.

**It adds; it does not delete.** Variables, tools and subscriptions already on the destination that the source doesn't have are left exactly where they are, and listed in the results so you can see the difference. Nothing is ever removed from the destination bot.

**Magic Port does press Save.** Unlike the prompt import, it commits each section as it goes — that's the only way a configuration import can work. Use a **blank bot** unless you mean to change an existing one; the import is gated behind a consent checkbox that says so.

> **The ZIP can contain credentials.** A tool's headers travel as written, so an `Authorization` header comes across with its value. The export is labelled accordingly — treat the file like a secret, and don't commit it to a public repo.

```mermaid
flowchart LR
    R[Source bot · 5-field or 2-field dashboard<br/>prompt + variables + tools<br/>+ analysis + webhooks] -- Magic Port export --> Z[(Single ZIP)]
    Z -- Magic Port import --> V[Destination bot · 2-field dashboard<br/>configured to match]
```

### Export many bots from the list
- On the bot list, the dock shows **Export** only. Click it, then click the bots you want; search and Select all work too.
- After **Confirm** you see just the chosen bots. Each one is opened, exported as its own Magic Port ZIP and closed again. You can stop at any time.
- A bot that can't be read is named in the report and the rest go on. On the 5-field dashboard, multi-node bots are skipped, and for a bot with several versions the one the dashboard opens is saved; the report says when another version takes calls.

### Create voicebot templates on the client panel
- Drop several Magic Port ZIPs, check the list, and press **Create**. The templates page opens by itself if another page is open.
- Filled for you: Template Name, Client Template ID, Language, Category, Type, Tags (from the bot's name, such as `PREDUE`, `POSTDUE`, `PDM`, `PDD` or `BUCKET 1`) and Context (the bot's variables). Everything goes in as plain text, without extra spaces or invisible characters.
- A missing tag is added to the panel. If the name is taken, the template is saved as `1_<name>`.
- **It presses Save for you**, one template at a time, and refreshes the page after each. Check that the right client is open first: the plugin can't tell.

### Find & replace across the whole bot
- Search every section at once, with live yellow highlights on the page and a match counter.
- **Match case** and **Whole word** — whole-word matching understands Hindi and other Indian scripts, so `जी` won't match inside another word.
- Jump between matches with **Enter / Shift+Enter**.
- **Replace all** rewrites every matching field in one go. Variable chips are protected, so a replace never renames a variable.

### Private by design
- Runs entirely in your browser. **No servers, no analytics, no tracking.** Your prompts are never sent anywhere.
- Only activates on the supported sites.
- The prompt import never clicks Save for you — you review it and save it yourself. There are three exceptions. **Magic Port** has to commit each section as it goes, so it saves on your behalf, behind a consent checkbox. **Post-call analysis keys import** presses Save once at the end on the 5-field and 2-field dashboards (not on the template pages). **Create Voicebot Template** saves each template after you press Create.

---

## Install

PromptPort is a standard Chrome (Manifest V3) extension. It should also load in other Chromium browsers such as Edge and Brave (tested on Chrome).

1. Download `PromptPort-v7.7.8.zip` from [**Releases**](../../releases/latest) and unzip it into a folder you'll keep.
   *(Or clone this repository and use the `extension` folder.)*
2. Open `chrome://extensions` and switch on **Developer mode** (top right).
3. Click **Load unpacked** and select the unzipped folder (the one containing `manifest.json`).
4. Click the PromptPort icon in the Chrome toolbar and turn on the main switch and the tools you want. **Everything is OFF after a first install**; a new version keeps the choices of the one before.
5. Open an assistant on the 5-field dashboard, or a voice agent on the 2-field dashboard. The PromptPort dock appears at the middle of the right edge; drag it to any border.

> **Already have an older PromptPort installed?** This version is listed as *PromptPort 7.7.8*. When two versions are switched on, only the latest is used on a page. Removing the older one is still the cleanest.

> **Work laptop with managed extensions?** Ask your IT admin to allow the extension. The [permissions](#permissions) section below is written for them.

---

## How it works

### Export
1. Open the assistant (5-field dashboard) or the agent's **Prompt** tab (2-field dashboard).
2. Click **Export** in the PromptPort dock.
3. Choose **Download 5 Buckets** or **Download 2 Buckets**.

> On a 2-field dashboard, **Download 5 Buckets** switches on once Main Prompt is organised under `# Objective`, `# Response Guidelines`, `# Conversation Flow` and `# FAQs`. The panel shows which headings it found and which are missing.

### Import
1. Click **Import** in the dock and drop a `.zip` or `.md` file (or click to choose one).
2. Review the diff for each field.
3. Click **Confirm import**.
4. Check the page, then press **Save** on the site to keep the changes — or **Undo import** to go back.

### Magic Port
1. Open the bot you want to copy (5-field or 2-field dashboard), click **Export** in the dock and choose **Magic Port**. You get one ZIP holding the prompt and the configuration.
2. On the 2-field dashboard, open the destination agent — ideally a **blank** one — and drop that ZIP into **Import**.
3. Read the summary: it lists what will be migrated and what won't (non-API tools, post-call tools).
4. Tick the consent box and confirm. Magic Port works through the agent's sections, saving each one as it finishes. If the page already has unsaved edits or fields that need fixing, it stops first and asks you to save or discard them.
5. Read the results screen. Anything it could not write is listed by name — nothing fails silently.

> Unlike a prompt import, this one presses **Save** for you. **Undo import** restores the prompt fields only — there is no one-click undo for configuration. Rehearse on a blank bot. If the page is reloaded or the session expires mid-run, the panel shows what was done when you next open it.

### Find & replace
1. Click **Find** in the dock and type. Matches highlight as you type.
2. Optionally fill **Replace with** and click **Replace all**.
3. Review, then press **Save** on the site.

---

## File format

**5-bucket ZIP**
```text
My Assistant.zip
├── 1_First_Message.md
├── 2_Objective.md
├── 3_Response_Guidelines.md
├── 4_Conversation_Flow.md
└── 5_FAQs.md
```

**2-bucket ZIP**
```text
My Assistant (2-bucket).zip
├── 1_First_Message.md
└── 2_Main_Prompt.md
```

**`2_Main_Prompt.md`**
```markdown
# Objective

Remind the customer about the upcoming EMI and get a clear commitment.

# Response Guidelines

- Speak in Hinglish, short turns
- Never threaten

# Conversation Flow

**Step 1:** Greet @{{customer_name}} and confirm identity.
**Step 2:** Mention the due date @{{due_date}}.

# FAQs

**Q:** Can I pay later?
**A:** Please pay before @{{due_date}} to avoid charges.
```

Writing files by hand? A line break you type stays a line break, and `@{{variable}}` becomes a variable chip on import.

---

## Permissions

| Permission | Why it's needed |
| --- | --- |
| `clipboardWrite` | Copies each section exactly as the site's editor formats it (variables, tables, lists). |
| `storage` | Keeps the toolbar ON/OFF switches and the dock's place on this computer only (`chrome.storage.local`). Nothing is synced or sent anywhere. |
| Host access to the supported dashboards (listed in `manifest.json`) | The only sites the extension runs on. A QA host is included so a migration can be rehearsed before touching production. |

On the 5-field dashboard, a small page script notices the assistant data the dashboard already loads, which helps name your ZIP files. It only ever repeats read-only requests, never a save. On the 2-field dashboard it also reads the open call's record from the page when you press Download on Client analysis, and on both dashboards it keeps the page's menus working in a background tab while a keys import runs. Neither makes a request.

---

## FAQ

**Does PromptPort save anything to the dashboard?**
For a prompt import, no — it writes into the editor exactly as if you had pasted it, and you review it and press Save yourself. **Magic Port is different**: it migrates a whole configuration, so it has to press Save for you, section by section. That import asks you to tick a consent box first, and it only ever adds — it never deletes anything already on the destination bot. **Post-call analysis keys import** also presses Save at the end on the 5-field and 2-field dashboards (2-field: the redesigned sidebar layout only), without a consent box; it adds missing keys and leaves the ones already on the bot as they are.

**What if an import goes wrong?**
Click **Undo import** — on the results screen or later from Import. Every prompt import is backed up first, and you can download that backup as a ZIP. Undo covers the prompt fields only: a post-call analysis keys import has no Undo, so use **Export keys** first if you want a copy.

**Will my variables survive?**
Yes. Chips export as `@{{name}}` and come back as real chips on import. Find & replace never edits a chip's name.

**Can I copy a bot from a 5-field dashboard to a 2-field dashboard?**
Yes. Export a 5-bucket ZIP from the 5-field dashboard and import it on the 2-field dashboard. The sections are combined into Main Prompt under `#` headings. It works the other way too.

**Can Magic Port copy my pre-call tools?**
Yes — pre-call and on-call API tools are migrated (post-call tools are not yet supported by the destination dashboard and are listed by name on the results screen).

**What happens if the destination bot already has variables or webhooks?**
They stay. Magic Port adds and updates; it never deletes. Anything on the destination that isn't in the source is reported back to you as "left in place" so you can decide what to do with it.

**Is the Magic Port ZIP safe to share?**
Treat it as a secret. Tool headers travel as written, so an `Authorization` header comes across with its value, and the file is labelled as containing credentials. Don't commit one to a public repo.

**Does it work with Hindi and other Indian languages?**
Yes. Export, import and whole-word search handle Devanagari and other Unicode scripts.

**Is my data sent anywhere?**
No. There is no server, no analytics and no tracking. Everything happens in your browser.

---

## Good to know

- PromptPort reads the editors on the page, so a large redesign of either dashboard could need an update. Please [open an issue](../../issues) if something stops working.
- On the 5-field dashboard, re-importing a list can change its spacing class in the editor. The text and the exported Markdown are unaffected.
- Collapsed sections on the 5-field dashboard are opened automatically before reading.
- Magic Port reads back everything it writes and re-checks it, because the destination dashboard renders some lists a moment behind its own backend. Anything it could not confirm is named on the results screen instead of being reported as done.
- Rehearse a migration on a blank bot first. Magic Port adds rather than replaces; running it twice on the same bot does not duplicate variables, tools or webhooks — they are reported as "already there".
- Saves are only reported as done when the dashboard confirms them after the click; anything refused or unconfirmed is named on the results screen.

---

## Roadmap ideas

- Magic Port in the 2-field → 5-field direction (today the destination is always a 2-field dashboard)
- Porting voice and speaking speed from a 5-field source
- One-click "compare two assistants"
- Export history inside the panel
- Firefox support

Ideas and pull requests are welcome.

---

## Contributing

1. Fork the repo and create a branch.
2. Load your copy with **Load unpacked** and test on both supported sites.
3. Open a pull request describing what changed and how you tested it.

---

## Disclaimer

PromptPort is an independent, community-built tool. It is not affiliated with, endorsed by, or sponsored by any voice-bot platform, and all trademarks belong to their owners.

---

## License

[MIT](LICENSE) — free to use, modify and share.

<div align="center">

Built by **Raj Savla** · [LinkedIn](https://www.linkedin.com/in/rbsavla/) · [GitHub](https://github.com/rbsavla24)

If PromptPort saves you time, star the repo so other prompt teams can find it.

</div>
