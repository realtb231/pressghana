# Press Ghana

A news website with a private editor and public comments.

- Only you can write, edit and delete stories (password protected).
- Every story has its own page and link, with a cover photo, extra photos and captions.
- Anyone can comment on a story. You can delete any comment.
- Sections, latest headlines, editor's picks, RSS feed, light and dark theme.
- No packages to install. It needs Node 22.13 or newer.

## Try it on your computer

```
ADMIN_PASSWORD=choose-a-password node server.js
```

Open http://localhost:3000. Sign in from the footer link ("Editor sign in").

## Put it online

The site needs a host that runs Node (or Docker) and keeps a small **persistent disk**,
because stories, comments and photos are stored in one folder (`DATA_DIR`).
Without a persistent disk, everything is lost each time the host restarts.

Settings to add on your host (see `.env.example`):

| Setting | What it is |
| --- | --- |
| `ADMIN_PASSWORD` | Your editor password. Use a long one. |
| `SITE_URL` | Your public address, for example `https://pressghana.com` |
| `DATA_DIR` | A folder on the persistent disk, for example `/data` |

Steps that work on most hosts (Render, Railway, Fly.io, a VPS):

1. Put these files in a GitHub repository (the `data` folder and `.env` are already ignored).
2. Create a new web service from that repository.
   - Start command: `node server.js` (or let it use the included `Dockerfile`).
3. Add a persistent disk and mount it at `/data`.
4. Add the three settings above.
5. Open the address the host gives you, sign in, and write your first story.
6. To use your own domain, add it in the host's "Custom domain" screen and update `SITE_URL`.

Check each host's current plans for persistent disks and HTTPS. Most give you HTTPS automatically.

## Backups

Everything lives in `DATA_DIR`: `pressghana.db` (stories and comments) and `uploads/` (photos).
Copy that folder now and then.

## Notes

- Comments appear straight away. A hidden field, a short delay and a limit of 5 comments per
  10 minutes per visitor block most spam. Delete anything unwanted while signed in.
- Photos are resized in your browser before upload (max 1600px wide).
- To change the look, edit `public/style.css`. To change sections, edit `CATS` at the top of `server.js`.
