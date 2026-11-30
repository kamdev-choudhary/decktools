If you work with object storage, you know the routine. You need to check one file in a bucket, so you open the AWS console, sign in, find the right account, click through five folders and wait. Or you're on Cloudflare R2, MinIO or Backblaze B2, where every provider has its own dashboard, and some (like a local MinIO) have barely any UI at all.

The CLI is great for scripts, but nobody wants to preview an image or browse 40,000 log files with `aws s3 ls`.

So I built **s3deck**: one web UI for S3 and every S3-compatible provider, started with one command.

```bash
# AWS S3, using your usual credentials (env vars, ~/.aws, SSO, ...)
npx s3deck

# Any S3-compatible endpoint
AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... npx s3deck http://localhost:9000
```

It connects, starts a local web app, and prints a URL and a login:

```
  s3deck v0.1.2

  ✓ Connected   MinIO at http://localhost:9000 (region us-east-1)
    Buckets     8 available
  ➜ Web UI      http://127.0.0.1:47715/
    Reachable   from this machine only (remote: ssh -L 47715:127.0.0.1:47715 ...)
    Login       admin / 3fH9kQ2xLmP_
```

No Docker image, no desktop app, and no CORS changes on your buckets.

![s3deck browsing a bucket with folders, sizes and storage classes](https://raw.githubusercontent.com/kamdev-choudhary/decktools/main/site/src/decks/s3deck/assets/shots/browse-dark.png)

## Works with any S3 provider

s3deck talks the S3 API, so it works with:

- **AWS S3** (every feature)
- **Cloudflare R2**
- **MinIO**
- **Backblaze B2**
- **DigitalOcean Spaces**
- **Wasabi**
- **Ceph RGW, Garage, LocalStack** and other self-hosted gateways

Features a provider doesn't support (like versioning on R2) are detected and **hidden instead of broken**. Path-style URLs for MinIO are picked automatically.

No credentials on the machine? s3deck still starts, and you can enter them in the browser. Pick a provider, paste a key and connect. You can add several connections and switch between them from the sidebar.

## What it does

### Browse buckets like folders

Every bucket is in the sidebar (or one `⌘K` away). Folders work like folders: breadcrumbs, sorting by name, size, date or storage class, and filtering as you type. Large folders load page by page while you scroll, so a bucket with millions of objects stays fast.

The bucket and folder are in the URL, so you can bookmark a folder or send a link to a teammate.

### Preview files without downloading

![Previewing an image in s3deck's side panel](https://raw.githubusercontent.com/kamdev-choudhary/decktools/main/site/src/decks/s3deck/assets/shots/preview-dark.png)

Press `Space` on a file and it opens in a side panel:

- images, video, audio and PDF
- text and code with syntax highlighting
- JSON, formatted
- **CSV as a table**
- Markdown, rendered

Large files are previewed from their first bytes only, so opening a 2 GB log doesn't download 2 GB.

![Previewing a CSV file as a table in s3deck](https://raw.githubusercontent.com/kamdev-choudhary/decktools/main/site/src/decks/s3deck/assets/shots/preview-csv-dark.png)

There's also a grid view with image thumbnails, which helps a lot for asset buckets.

![s3deck grid view with image thumbnails](https://raw.githubusercontent.com/kamdev-choudhary/decktools/main/site/src/decks/s3deck/assets/shots/grid-dark.png)

### Upload and download gigabytes

- **Drag and drop** files or whole folders onto the page, or paste a screenshot with `⌘V`.
- Large files go up in **parallel multipart chunks** with progress, speed, time left, pause and cancel.
- **Resumable uploads.** If the network drops or you close the tab, add the same file again and it continues from the parts already uploaded.
- **Downloads stream** straight from storage. Select several files or a folder and get one ZIP, built on the fly with no temporary files.

Uploads go through the s3deck server, which is why your bucket needs no CORS rules.

### Copy, move, rename and sync

Copy, move and rename files and folders, inside a bucket or **between buckets**. It uses server-side copy (multipart copy for files over 5 GB), so the data never passes through your machine. You can also drag files onto a folder or breadcrumb to move them.

**Sync and compare** checks two folders, even on different providers (say R2 → S3), shows what's missing or different, and then copies or mirrors in a background job with live progress.

Deleting a folder first shows how many objects and bytes are inside. On versioned buckets, **Show deleted files** lists deleted objects so you can restore them in one click.

### Share links

![Creating a presigned share link in s3deck](https://raw.githubusercontent.com/kamdev-choudhary/decktools/main/site/src/decks/s3deck/assets/shots/share-dark.png)

Create a **presigned download link** for any object, with an expiry from minutes to 7 days, and copy it in one click. You can also create **upload links** that let someone put one file at a given key, which is handy for collecting files from clients. For public buckets you can copy the direct URL or your custom domain URL.

### Manage everything else

![Object versions in s3deck](https://raw.githubusercontent.com/kamdev-choudhary/decktools/main/site/src/decks/s3deck/assets/shots/versions-dark.png)

- **Versions:** list versions and delete markers, preview or download any version, restore an older one
- **Metadata and tags:** edit `Content-Type`, `Cache-Control`, custom `x-amz-meta-*` fields and tags, on one object or many at once
- **Bucket settings:** versioning, CORS, lifecycle rules, bucket policy and public access, each with a JSON editor that validates before saving
- **Storage classes and Glacier:** move objects between classes and restore archived objects
- **Encryption and object lock:** see the KMS key, retention and legal hold
- **Incomplete uploads:** find abandoned multipart uploads (you're billed for them until they're aborted) and clean them up

![s3deck bucket settings: region, encryption, versioning, CORS, lifecycle and policy at a glance](https://raw.githubusercontent.com/kamdev-choudhary/decktools/main/site/src/decks/s3deck/assets/shots/settings-dark.png)

**Storage usage** calculates the size and object count of a bucket or folder, broken down by subfolder and storage class. It finally answers "what is eating our storage bill?"

![Storage usage broken down by folder and storage class](https://raw.githubusercontent.com/kamdev-choudhary/decktools/main/site/src/decks/s3deck/assets/shots/usage-dark.png)

### Built for teams too

You can share one s3deck with your team without sharing the access key:

- **Users and roles:** viewers browse, preview, download and share; editors also upload, edit and delete; admins manage buckets, settings and users
- **Single sign-on** with Google, Microsoft, Okta, Auth0, Keycloak or any OpenID Connect provider
- **Activity log:** every upload, delete, move and sign-in, with who, when and from where
- **Remembered connections**, stored on the server encrypted with AES-256-GCM

## Security

An admin panel that holds your cloud keys has to be careful:

- **Your keys never reach the browser.** The server signs every S3 request, and the UI only receives object data and the links you choose to create.
- **Login is on by default**, with a random password printed at startup
- Binds to **`127.0.0.1`** unless you pass `--host`
- CSRF protection and rate-limited logins
- **HTML and SVG files are never rendered as pages**, so a malicious file in a bucket can't run scripts in s3deck
- A **`--readonly`** mode that blocks uploads, edits and deletes

```bash
# Cloudflare R2, read-only
npx s3deck "https://$CF_ACCOUNT_ID.r2.cloudflarestorage.com" --region auto --readonly

# A key that can only access one bucket
npx s3deck --bucket my-app-uploads
```

(`--readonly` is a safety net. For real protection, give s3deck a key whose IAM policy only allows what you need.)

It runs fine behind nginx or Caddy. It's one port with relative URLs, and there's an optional `--base-path` if you want to serve it under `/s3`.

## How it's built

- **Server:** [Hono](https://hono.dev) on Node.js with the AWS SDK v3
- **UI:** React, TanStack Query, [shadcn/ui](https://ui.shadcn.com) and Tailwind CSS
- **Build:** Vite and tsdown, bundled into one self-contained npm package

A few things I learned building it:

1. **"S3-compatible" means "mostly compatible".** Every provider skips a few APIs. Detecting what's supported and hiding the rest made the UI work everywhere instead of showing errors.
2. **Proxying uploads removes a whole class of problems.** Streaming through the server means no CORS setup, no keys in the browser, and resumable multipart uploads I fully control.
3. **Listing is the expensive part.** Pagination everywhere, and on-demand size calculation, keep big buckets fast.

## Try it

You need Node.js 20+.

```bash
# Local MinIO with its default credentials
AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin npx s3deck http://localhost:9000 --open
```

- ⭐ GitHub: https://github.com/kamdev-choudhary/decktools
- 📦 npm: https://www.npmjs.com/package/s3deck

s3deck is open source (MIT) and still pre-1.0, so feedback really helps. If your provider misbehaves or something is missing, please [open an issue](https://github.com/kamdev-choudhary/decktools/issues). And if it saves you a trip to the AWS console, a star on GitHub means a lot. 🙏

It's part of **decktools**, a small family of one-command web UIs. There's also [pgdeck](https://www.npmjs.com/package/pgdeck) for PostgreSQL and [redisdeck](https://www.npmjs.com/package/redisdeck) for Redis.

Which S3 provider do you use, and what do you manage it with? Let me know in the comments.
