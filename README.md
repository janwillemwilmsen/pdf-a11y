# PDF accessibility checker

Drag PDF files into the browser, or enter the web address of a PDF, and see which accessibility issues they have, on which pages, and how to fix them. The checks are done by [veraPDF](https://docs.verapdf.org/), running locally in Docker.

## Start

Copy `.env.example` to `.env` and fill in the passwords. Then, with Docker Desktop running:

```
docker compose up -d --build
```

Open http://localhost:3000. Stop it with `docker compose down`.

The home page explains the app and has the login. Only that page and `/help` are open to everyone; the checker is on `/check`.

## Settings

These go in `.env`, which Git ignores. Run `docker compose up -d` after changing it.

| Setting | Default | Meaning |
| --- | --- | --- |
| `AUTH_USER`, `AUTH_PASSWORD` | empty | Login for the checker and history; leave both empty for no login |
| `ADMIN_USER`, `ADMIN_PASSWORD` | empty | Login for `/admin`, which also works for the rest; leave both empty to switch `/admin` off |
| `PORT` | 3000 | Port on your computer |
| `MAX_FILE_MB` | 100 | Largest accepted file |
| `CONCURRENCY` | 2 | Files checked at the same time |

## Signing in

You stay signed in for 14 days, or until you choose **Sign out**. Changing a password in `.env` signs everyone out who used it. After 10 wrong passwords, a visitor has to wait 15 minutes.

## Checking a web address

The server downloads the file and checks it like an upload. Only public addresses on the standard web ports work: files on your own network, or behind a login, need to be uploaded. This stops people from using the server to reach internal systems. The history shows the address without anything after the `?`, because that part can contain access tokens.

## Files

`/files` is an explorer for all stored PDFs. Make folders, add PDFs (each is scanned straight away), rename, move, search, sort, view and download. Everyone who can sign in shares the same folders; only the admin can delete.

- Click a file to check and fix it. Every change adds a version to the same file; there are no separate “repaired” copies.
- A new name goes to all versions. Names are unique in a folder: a second `report.pdf` becomes `report (2).pdf`.
- PDFs checked on `/check` land in the top folder. Files that can't be checked, such as protected PDFs, aren't stored.
- Only empty folders can be deleted. Deleting a file also deletes all its versions and results.
- Scans from before the explorer are turned into files once, when this version starts for the first time.

## Checking and fixing

Click a file, or **Open and fix** on a result, to open its workspace: the PDF in Darkline, and next to it three tabs. Nothing is changed until you choose it.

**Issues** is what veraPDF found, in red and sorted by what to do: solved by the automatic fixes, fix here, or fix in the source document. An opened issue lists its places. **Page** shows a place, **Fix** leads to the right item. The red marks on the page are the places you have to look at.

**Fix automatically** makes a new version with safe fixes:

- A title and language if they are missing, descriptions for links, tab order, correctly built list items and corrected settings. Documents of 5 pages or more without an outline (bookmarks) get one from their headings. A missing title comes from the file name and a missing language from the text, so check those.
- Only a PDF **without tags** also gets tags, from [OpenDataLoader Accessure](https://github.com/opendataloader-project/opendataloader-pdf-accessure). It detects headings, lists, tables and images, and makes mistakes. PDFs that already have tags skip this step, because it would replace good tables and image descriptions with guesses.
- Image descriptions aren't made up, and the PDF doesn't get a claim to be PDF/UA. Add that only after a person has checked it.

**Content** is what is in the PDF. Every item starts with its tag, in a menu where you change it. Grey is ordinary; an item only has a red label if veraPDF reported something about it.

- **This page**: everything in reading order, with the same names on the page itself; click one to choose it. Change text into a heading, paragraph, list item, image or decoration, join texts, and read items earlier or later
- **Not tagged**: say what each piece is, split or join pieces, or mark them as decoration, also all at once
- **Headings**, **Images**, **Tables** and **Lists** in the whole document: levels and bookmarks, descriptions, header cells by row, column or single cell. An image can become text, and a table or list that isn't one can become paragraphs

**Other checks** is what veraPDF doesn't check: title and language, links, contrast (WCAG 1.4.3, with a suggested colour that is shown on the page, and a calculator), texts in other languages, and a checklist of 19 points that a person has to judge. Picking a colour from the page works in Chrome and Edge. The answers of the checklist are saved straight away and included in the JSON report.

- **Apply** saves your changes in Darkline first, applies all choices together, scans, and opens the PDF again at the same page.
- **Save** in Darkline (Ctrl+S) also scans. Everything changed by hand in one visit makes one version.
- **Versions** lists all versions. Open an older one to look at it, or to make it the current one again.
- The workspace can't build tables, change which cells are merged or edit form fields; use the source document or another PDF editor for that.
- Protected PDFs can't be changed, a digital signature isn't valid anymore after a change, and a scan without text needs text recognition (OCR) first. Automatic fixes run one at a time and take from a few seconds to a few minutes.

### Darkline

[Darkline](https://github.com/anomalyco/darkline) is a free PDF editor (MIT or Apache 2.0) that runs in the browser.

- Exports and copies under another name go to your own computer.
- Editing can damage tags, which is why every save is scanned. veraPDF's result counts, not Darkline's own accessibility check, which is smaller.
- PDFs stay on your server and in your browser: the page isn't allowed to contact other sites. Darkline's text recognition downloads its models from its makers, so that doesn't work here.

Darkline's ready-made browser version is in `darkline/web`, compressed but otherwise unchanged. `darkline/bridge.js` replaces one of its files, to open and save files here. `node darkline/update.mjs <version>` fetches a newer one; test opening and saving after that.

## History

Every completed check is saved with its file name, date, full result and the PDF itself, which can be viewed from the result. Everyone who can sign in can see all scans and PDFs on `/history`. They stay until they are deleted on `/admin`, so keep an eye on disk space. Scans made before PDFs were stored only show the result.

The history is an SQLite database plus a folder with PDFs, both in the Docker volume `scans`. It survives updates and `docker compose down`, but `docker compose down -v` deletes it.

## Standards

- **PDF/UA-1**: the default, suitable for most PDFs.
- **PDF/UA-2** and **WTPDF 1.0 Accessibility**: only for PDF 2.0 files; older files always fail these.

The result also shows what the PDF says about itself: its version, whether it has tags, and which standard it claims to follow. Many PDFs claim none. If another standard suits the file better, the result says so. This needs the repair container.

Fixing works for all of these. It keeps the PDF's version, so it can't turn an older PDF into a PDF/UA-2 file.

The scan checks PDF/UA, not WCAG. A file that passes still needs a person to check that alternative text is meaningful, the reading order is logical and contrast is sufficient. **Content** and **Other checks** help with that, but they can't prove that a file meets WCAG.

## How it works

- `server.js` serves the pages and passes each upload to veraPDF. It has no npm dependencies.
- `lib/auth.js` handles signing in and out.
- `lib/report.js` turns veraPDF's report into the format the page uses. `lib/guidance.js` holds the plain-language titles, fixes and explanations, for the results and for `/help`.
- `lib/download.js` downloads PDFs from web addresses and blocks internal ones.
- `lib/store.js` saves the scan history and the PDFs. `lib/files.js` holds the folders and files of the explorer. `lib/wcag.js` holds the points of the WCAG checklist.
- `repair/` is a separate container with Python and Java that repairs PDFs. `repair.py` holds the automatic fixes, `review.py` the corrections by a person, `places.py` where issues are on the page, `colours.py` the contrast, `phrases.py` the links and words in another language, `server.py` receives the files. Checking keeps working without it.
- `public/edit.js` is the workspace: `issues.js`, `content.js` and `wcag.js` are its tabs, and `model.js` holds the choices that aren't applied yet.
- `darkline/` holds the editor; `lib/darkline.js` gives its files to people who are signed in.
- `verapdf/validator.xml` overrides veraPDF's settings. The image's default lists only one location per failed rule; this lists up to 500.

veraPDF and the repair service process uploads inside their containers, which have no internet access. The local port is only open to your own computer. Use the Coolify setup below to put it online.

## Deploy on Coolify

`compose.coolify.yaml` is a separate setup for servers. It requires both logins, publishes no ports and needs no files on the server.

1. Push this folder to a Git repository and add it in Coolify as a new resource.
2. Choose the **Docker Compose** build pack and set the compose file location to `/compose.coolify.yaml`.
3. Set the environment variables `AUTH_USER`, `AUTH_PASSWORD`, `ADMIN_USER` and `ADMIN_PASSWORD`; `.env` isn't in Git, so Coolify doesn't get it. Use long, random passwords.
4. Give only the `web` service a domain, including the port: `https://pdf.example.com:3000`. The port tells Coolify's proxy where to send traffic; visitors use the address without it. Use `https`, so that nobody on the way can read the passwords.
5. Deploy. The server needs about 2 GB of free memory for veraPDF and 1.5 GB for repairs.

`MAX_FILE_MB` and `CONCURRENCY` work here too. Unlike in the local setup, veraPDF and the repair service may have internet access, because Coolify manages the network.

## Tests

```
npm test
docker compose build repair
docker run --rm -v "./repair:/src:ro" -w /src pdf-a11y-repair python -B -m unittest test_repair
```

The first tests the web app, the last the repairs.
