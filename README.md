# Wildflower Canines — Website

Marketing site for Wildflower Canines, a Las Vegas dog training and boarding company. Plain HTML/CSS frontend served by a small Node/Express backend that handles contact and booking emails.

## Structure

```
server.js            Backend: static files + contact and booking email endpoints
lessons.js           Lesson approvals: location, review, calendar event, changes
package.json         Node runtime dependencies and start script
public/
├── index.html       Home: hero, services preview, about Bri, testimonials, contact CTA
├── about.html       Story, Luke 12:27 philosophy, mission/vision, values, photo gallery
├── services.html    Private Lessons, Day Training, Board and Train, Boarding, how to start
├── book-eval.html     Schedule with me page and booking request form
├── contact.html     Legacy contact page with the original contact form
├── 404.html
└── assets/
    ├── css/style.css   All styles; brand colors live in :root
    ├── js/main.js      Nav, scroll reveals, socials, contact and booking forms
    ├── brand/          Logo, wordmark, favicons, botanical line art (SVG)
    └── img/            Web-optimized photos
```

## Settings to update

The contact page posts to `/api/eval` and the booking page posts to `/api/booking`. Both send email from the backend with Nodemailer.

- `NOTIFY_EMAIL` — where contact and booking requests are emailed. Defaults to `wildflowercanines@gmail.com`.
- `GMAIL_USER` + `GMAIL_APP_PASSWORD` — preferred Gmail sender credentials.
- Optional SMTP fallback: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`.
- `MAIL_FROM_NAME` / `MAIL_FROM` — optional sender name/address overrides.
- `BOOKING_APPROVAL_SECRET` — signs the Approve/Decline links in booking emails. Use a long random value (`openssl rand -hex 32`). Without it, booking emails still send but have no links. Changing it breaks links already sent.
- `PUBLIC_URL` — optional site address for those links. Defaults to Render's `RENDER_EXTERNAL_URL`, then `http://localhost:PORT`.
- `GOOGLE_CALENDAR_ID` + `GOOGLE_SERVICE_ACCOUNT_JSON` — optional. Add approved bookings to Google Calendar; see [Google Calendar](#google-calendar).
- `social.instagram` / `facebook` / `tiktok` — full profile URLs. Icons appear in the footer only for the ones that are filled in.

## Booking requests

There is no database; requests live only in email.

1. The client picks an evaluation call or lesson (preferred date and time) or a boarding stay (drop-off and pick-up dates).
2. Bri gets the details with Approve and Decline links, and the client gets a "we received your request" email.
3. Opening a link emails the client the answer, except approving a lesson, which has its own steps (below). Links expire after 14 days. The page submits itself with JavaScript so that email scanners fetching the link do not trigger it.

The server remembers answered requests in memory to avoid sending twice. A restart clears that memory. Approved lessons do not rely on it.

### Lesson approvals

Approving a lesson asks for a location, then shows a review screen that warns about calendar overlaps. **Confirm and Send** saves the calendar event first, then emails the client.

- The calendar event is the record of the lesson. Its ID comes from the booking, so a repeat tap or a restart cannot add a second one. Private properties on it store what the client was last emailed.
- Opening the same Approve link later shows the lesson, with options to change it, send an update, or cancel it. This keeps working after 14 days while the lesson is on the calendar, so treat that email as private.
- If the calendar save fails, nothing is emailed. Bri can try again, or email the client without the calendar and add the event later from a link sent to her.
- Saved locations live in a private calendar event dated January 1, 2000. Deleting it clears the list.

### Google Calendar

Approving a booking adds an event to Bri's calendar: 30 minutes for an evaluation call, the chosen length for a lesson, and drop-off to pick-up for boarding. Declining adds nothing. For evaluation calls and boarding, the approval email still sends if the calendar is not set up or Google returns an error, and the page Bri sees says what happened.

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Google Calendar API**.
2. Under **IAM & Admin > Service Accounts**, create a service account. It needs no project roles.
3. Open it, go to **Keys**, and add a new **JSON** key. Treat the downloaded file like a password and never commit it.
4. In Google Calendar, open the calendar's **Settings and sharing**, share it with the service account's email (`client_email` in the key file), and choose **Make changes to events**.
5. In Render, set `GOOGLE_CALENDAR_ID` to the **Calendar ID** under **Integrate calendar** (for a main calendar, the Gmail address) and `GOOGLE_SERVICE_ACCOUNT_JSON` to the key file's contents, as raw JSON or base64.
6. For reminders, open the same **Settings and sharing** page signed in as the calendar's owner and add event notifications for 1 day and 1 hour. Google keeps reminders private to each account, so the ones the website sets do not reach the owner's phone.

## Brand

- Colors: cream `#FBF7EC`, sand dune `#E9E1C4`, thistle `#D3BBDD`, vanilla custard `#FEEAAE`, almond silk `#EBCCC1`, powder blue `#B9C9DF`, ash grey `#ADB5A6`, sage `#8A9683` (buttons), deep plum `#4A3A6B` (all text), brown `#7B4331` (tiny details only).
- Fonts: Quicksand (headings), Poppins (body), from Google Fonts.
- No pricing anywhere on the site; visitors are directed to the contact form.

## Local preview

```bash
npm install
cp .env.example .env
# Fill in Gmail or SMTP env vars
npm start
# open http://localhost:3000
```

## Deploy

Render should run this as a Node Web Service, not a Static Site:

- Build command: `npm install`
- Start command: `npm start`
- Required env vars: `NOTIFY_EMAIL`, plus either `GMAIL_USER` + `GMAIL_APP_PASSWORD` or the `SMTP_*` set. Add `BOOKING_APPROVAL_SECRET` for Approve/Decline links.
- Render's free web services block SMTP ports 25, 465 and 587, so email needs a paid instance or an SMTP provider on another port.
- Auto-deploy from `main` can remain enabled.
