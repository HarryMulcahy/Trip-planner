# Wander — social trip planner

Friend groups plan trips together: chat, itinerary and cost splitting in one place.
**Zero dependencies**: a Node server built only on Node's standard library, a vanilla-JS frontend, and a JSON file for storage. No `npm install` step.

## Run it

```bash
cd ~/wander
npm start            # → http://127.0.0.1:3000
```

- `PORT=8080 npm start`: use a different port
- `HOST=0.0.0.0 npm start`: let friends on the same network connect (http://<your-ip>:3000)
- `WANDER_DATA=/path/to/file.json`: where data is stored (default `./data/wander.json`)
- `COOKIE_SECURE=1`: set this when serving over HTTPS
- `TRUST_PROXY=1`: set this behind a reverse proxy such as Caddy or nginx, so the login rate limit sees real visitor IPs (from `X-Forwarded-For`). Only use it when a proxy you control sets that header.
- `npm run dev`: restarts the server automatically when files change
- `npm test`: runs 35 tests (money maths, currency conversion, scoring, exports, every API route, receipts, map lookups, app-install files, and loading data saved by earlier versions)

Requires Node 20 or later.

## Put it on your phone (free, always on)

Wander needs a server that's always running and served over HTTPS. HTTPS is what lets phones add it to the home screen and use it offline. Oracle Cloud's **Always Free** tier gives you a small server at no cost. The setup takes about 20 minutes and you only do it once.

1. **Sign up** at <https://www.oracle.com/cloud/free/>. You'll need a card for identity checks; Always Free resources aren't charged. Choose your **home region** carefully because it can't be changed later; for Ireland, *UK South (London)* or *Germany Central (Frankfurt)* are close.
   *Recommended:* afterwards, upgrade the account to **Pay As You Go** (Billing → Upgrade). As long as you stay within the Always Free limits it still costs nothing, and Oracle doesn't reclaim "idle" servers on paid accounts. A quiet trip planner looks idle. Set a budget alert (e.g. €1) for peace of mind.
2. **Create the server:** Compute → Instances → *Create instance*.
   - Image: **Canonical Ubuntu 24.04**.
   - Shape: **VM.Standard.E2.1.Micro** (*Always Free-eligible*) is plenty for Wander. *Ampere A1* also works if it's available.
   - Networking: keep the defaults and make sure *Assign a public IPv4 address* is on.
   - SSH keys: choose *Generate a key pair* and **download the private key**.
3. **Open the web ports** in Oracle's network firewall. Open the instance, click its subnet, then the *Default Security List*, then *Add Ingress Rules*. Add two rules with source `0.0.0.0/0`, IP protocol TCP, and destination ports `80` and `443`.
4. **Connect** with the IP shown on the instance page:
   ```bash
   chmod 600 ~/Downloads/ssh-key-*.key
   ssh -i ~/Downloads/ssh-key-*.key ubuntu@<public-ip>
   ```
   If you'd rather not SSH from a work laptop, use **Cloud Shell** (the `>_` icon at the top of the Oracle console). Upload the key there and run the same command.
5. **Install Wander** (on the server):
   ```bash
   curl -fsSLO https://raw.githubusercontent.com/HarryMulcahy/Trip-planner/main/deploy/oracle-setup.sh
   sudo bash oracle-setup.sh
   ```
   It prints your address, e.g. `https://129-151-10-20.sslip.io`. [sslip.io](https://sslip.io) is a free name that points at your IP, so no domain is needed. If the HTTPS certificate fails, create a free subdomain at [duckdns.org](https://www.duckdns.org) pointing at the IP and re-run with `sudo DOMAIN=yourname.duckdns.org bash oracle-setup.sh`.
6. **On your phone:** open the address in Safari, then *Share → Add to Home Screen*. (On Android, use Chrome's *Install app*.) Create your account, then share trip invite codes with friends; they use the same address.

**Afterwards:**

| | |
|---|---|
| Get the latest code after a push | `sudo bash /opt/wander/deploy/update.sh` (on the server) |
| Is it running? / live log | `systemctl status wander caddy` / `journalctl -u wander -f` |
| Backups | Daily, in `/var/backups/wander-YYYY-MM-DD.tgz` (14 kept). Copy one off occasionally: `scp -i <key> ubuntu@<ip>:/var/backups/wander-*.tgz .` |
| Move your local trips across (optional) | `scp -i <key> -r data ubuntu@<ip>:/tmp/wdata`, then on the server: `sudo cp -r /tmp/wdata/. /var/lib/wander/ && sudo chown -R wander:wander /var/lib/wander && sudo systemctl restart wander` |

The setup script runs Wander as an unprivileged service that can only write its own data folder. It listens only on localhost, with Caddy in front handling HTTPS and certificate renewal. It sets `COOKIE_SECURE=1` (cookies only over HTTPS) and `TRUST_PROXY=1` (so the login rate limit applies per visitor rather than to the proxy).

## Features

| | |
|---|---|
| **Multiple, isolated trips** | Each trip has its own members, chat, itinerary and money. Non-members get a 404 on every trip route. Join with an 8-character invite code; the organiser can reset the code. |
| **Group chat** | One chat per trip, updated by polling every 3 s. Adding items, recording payments and people joining or leaving all post system messages in the chat, so plans stay in context. |
| **Itinerary** | Activities, stays, transport and food, each with date/time, location, price, payer, a split (equal among selected people, or custom amounts that must add up to the price), a 1–5 ease-of-access rating, and notes. Items are grouped by day with "Day N" labels. |
| **Money owed** | Net balance per person, a chart of who owes and who gets back, and a "who pays whom" list using greedy debt minimisation (at most n−1 transfers). "Mark paid" records the payment, and balances update for everyone. |
| **Home** | Upcoming trip cards with a countdown, booking progress, your balance and unread badges. A "Needs your attention" list (mentions, missing RSVPs, money you owe, polls you haven't voted in, things still to book). A Monday-first calendar showing every trip, with each day's plans. |
| **Booking status** | Each item is an Idea, To book or Booked (click the tag to change it), with an optional booking reference and link. A progress bar shows how much is booked, and you can filter by status. |
| **Polls** | Post one from the chat (Poll button): one choice or several, live vote bars, closed by whoever made it or the organiser. The winning option can go straight into the itinerary. |
| **RSVP** | Going, maybe or can't make it, plus arrival and departure dates. New costs default to being split among people who are around that day. |
| **Private budget** | Set your own ceiling per trip and see your share against it. Nobody else can see it. |
| **Social** | Likes and comment threads on items, @mentions with autocomplete and highlighting, and unread and @ badges in the sidebar. |
| **Export** | A calendar file (.ics) for Apple, Google or Outlook calendars, and a spreadsheet (.csv) with items, everyone's shares, balances and settle-up. |
| **Duplicate** | Duplicate on any item copies it, e.g. for daily breakfasts or the return leg. |
| **Multiple currencies** | Price any item in its own currency; balances are always in the trip's main currency. Rates are entered by hand, either in the item form or on the Exchange rates card in People. Changing a rate re-converts every item in that currency. Conversion is exact (integer maths), and custom splits stay proportional. |
| **Receipts** | Up to 5 photos per item (Receipt button). The browser shrinks them to roughly 1600 px JPEGs and removes photo metadata such as GPS location. They're stored in `data/uploads/` and only trip members can view them. |
| **Map** | A Map tab showing numbered pins in itinerary order, joined by a route line. Drag to pan; scroll, double-click or press +/− to zoom. "Find places" looks up item locations via OpenStreetMap; you can also click to place or move a pin. |
| **Installable app** | Add Wander to your home screen or dock. A service worker keeps the last-viewed trips readable offline, and a banner shows when you're offline. Cached data is cleared on log-out. |
| **Worthiness score (experimental)** | A 0–100 score with a full breakdown table. Anyone can adjust the weights and parameters with a live preview, then save them for the group. |

### Score formula

```
score = 100 × Σ(weightᵢ × subscoreᵢ) ÷ Σ(weightᵢ)       over components that have data
  activities = min(1, activityCount ÷ targetActivities)
  ease       = (avgEase − 1) ÷ 4
  cost       = max(0, 1 − costPerActivity ÷ maxCostPerActivity)
  interest   = average over activities of min(1, likes ÷ members)
  costPerActivity = (total trip cost ÷ members) ÷ activityCount
```

Defaults: weights 35/25/20/20 (activities/ease/cost/interest), target 6 activities, a cost per activity of €150 per person scores zero.
If a component has no data (no ease ratings yet, or no activities to divide the cost by), it is left out and its weight goes to the others. Missing data doesn't count against the trip.
The formula lives in one place, `public/lib/calc.js`. The browser (for the live preview) and the server both use it, so this is the file to edit when refining the formula.

## Layout

```
server.js            HTTP server + JSON API + static files (Node built-ins only)
public/index.html    shell
public/app.js        UI (vanilla JS, hash routing, no build step)
public/app.css       styles, light + dark
public/lib/calc.js   shared pure logic: money parsing, splits, balances, settle-up, score
public/lib/export.js .ics and .csv builders (pure, tested)
public/sw.js         service worker (offline + install)
public/manifest.webmanifest, public/icons/   app-install metadata and icons
scripts/make-icons.mjs  regenerates the icons (writes PNG directly, no dependencies)
deploy/              oracle-setup.sh (one-time server setup) + update.sh
data/                wander.json + uploads/ (receipt photos) — back this folder up
test/                node:test suites (no sockets needed)
```

## Security notes

- Passwords are hashed with scrypt and a per-user salt. Login uses constant-time comparison and is rate-limited per IP.
- Sessions use an HttpOnly, SameSite=Lax cookie. Only a SHA-256 of the token is stored.
- CSRF protection: cross-origin requests are rejected, and write requests must send `Content-Type: application/json`.
- Strict Content-Security-Policy. All user text is rendered via `textContent`, never as HTML. The only outside origin the page may load from is `tile.openstreetmap.org` (map images). Place search goes through the server, so the page itself never contacts third parties.
- Receipt uploads must start with JPEG magic bytes (the Content-Type header isn't trusted), are capped at 3 MB, and are served only to trip members.
- Item links must be http(s), so `javascript:` URLs can't be saved.
- All money is stored as integer cents, so there are no floating-point rounding errors.

## Limits / next steps

- Storage is a single JSON file, rewritten on every change. Fine for friends and family; switch to SQLite (`node:sqlite`) if it grows.
- Chat uses polling, not WebSockets.
- There's no password reset and no way to remove another member.
- **Outside services (no packages, but network calls):** map images come from OpenStreetMap's tile server, and place search uses Nominatim (limited to 1 request per second, results cached). Both are fine for personal use under their policies. If your network blocks them, the map shows no background and "Find" fails with a clear message; placing pins by hand still works.
- Exchange rates are typed in by hand; nothing fetches live rates.
- The installable app and offline mode need a secure origin: `localhost`/`127.0.0.1`, or HTTPS. Sharing over plain `http://<your-ip>` on Wi-Fi works, but without offline mode.
