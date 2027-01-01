require("dotenv").config();

const crypto = require("crypto");
const path = require("path");
const express = require("express");
const nodemailer = require("nodemailer");
const createLessons = require("./lessons");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "128kb" }));
app.use(express.urlencoded({ extended: false, limit: "128kb" }));

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SERVICES = new Set([
  "Private Lessons",
  "Day Training",
  "Board and Train",
  "Boarding (existing clients)",
  "Not sure yet"
]);

let mailer;

function clean(value, max = 500) {
  return String(value || "").trim().slice(0, max);
}

function escHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  }[char]));
}

function getMailer() {
  if (mailer) return mailer;

  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
    mailer = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD
      }
    });
    return mailer;
  }

  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    mailer = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: String(process.env.SMTP_SECURE || "").toLowerCase() === "true",
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });
    return mailer;
  }

  throw new Error("Email is not configured. Set GMAIL_USER/GMAIL_APP_PASSWORD or SMTP_* env vars.");
}

function wantsJson(req) {
  return req.is("application/json") || String(req.get("accept") || "").includes("application/json");
}

function sendError(req, res, status, message) {
  if (wantsJson(req)) return res.status(status).json({ error: message });
  return res.status(status).send(message);
}

app.post("/api/eval", async (req, res) => {
  try {
    const body = req.body || {};

    // Honeypot: pretend success for bots so they do not learn the field worked.
    if (body._honey) {
      if (wantsJson(req)) return res.json({ ok: true });
      return res.redirect(303, "/thank-you.html");
    }

    const inquiry = {
      name: clean(body.name, 100),
      email: clean(body.email, 160).toLowerCase(),
      phone: clean(body.phone, 60),
      dogName: clean(body.dog_name, 100),
      dogDetails: clean(body.dog_details, 160),
      service: clean(body.service, 80),
      message: clean(body.message, 3000)
    };

    if (!inquiry.name || !inquiry.email || !inquiry.dogName || !inquiry.service || !inquiry.message) {
      return sendError(req, res, 400, "Please fill out all required fields.");
    }
    if (!EMAIL_RE.test(inquiry.email)) {
      return sendError(req, res, 400, "Please enter a valid email address.");
    }
    if (!SERVICES.has(inquiry.service)) {
      return sendError(req, res, 400, "Please choose a valid service.");
    }

    const to = process.env.NOTIFY_EMAIL || "wildflowercanines@gmail.com";
    const fromEmail = process.env.MAIL_FROM || process.env.GMAIL_USER || process.env.SMTP_USER;
    if (!fromEmail) throw new Error("MAIL_FROM, GMAIL_USER, or SMTP_USER must be set.");

    const subject = `New eval request from ${inquiry.name}${inquiry.dogName ? ` about ${inquiry.dogName}` : ""}`;
    const rows = [
      ["Name", inquiry.name],
      ["Email", inquiry.email],
      ["Phone", inquiry.phone || "-"],
      ["Dog", `${inquiry.dogName}${inquiry.dogDetails ? ` - ${inquiry.dogDetails}` : ""}`],
      ["Service", inquiry.service],
      ["Message", inquiry.message]
    ];
    const text = rows.map(([label, value]) => `${label}: ${value}`).join("\n");
    const html = [
      "<table cellpadding=\"6\" cellspacing=\"0\" border=\"0\">",
      ...rows.map(([label, value]) => `<tr><th align="left">${escHtml(label)}</th><td>${escHtml(value).replace(/\n/g, "<br>")}</td></tr>`),
      "</table>"
    ].join("");

    await getMailer().sendMail({
      from: `"${process.env.MAIL_FROM_NAME || "Wildflower Canines"}" <${fromEmail}>`,
      to,
      replyTo: inquiry.email,
      subject,
      text,
      html
    });

    if (wantsJson(req)) return res.json({ ok: true });
    return res.redirect(303, "/thank-you.html");
  } catch (err) {
    console.error("eval request failed:", err);
    return sendError(req, res, 500, "Something went wrong sending your eval request. Please try again in a moment.");
  }
});

const BOOKING_SERVICES = new Set(["Evaluation call", "Lesson", "Boarding", "Boarding stay"]);
const BOOKING_EMAIL_RE = /^[^\s@,;:<>()"\\]+@[^\s@,;:<>()"\\]+\.[^\s@,;:<>()"\\]+$/;
const BOOKING_LINK_DAYS = 14;
const BOOKING_LINK_NOTES_MAX = 1000;
const CALENDAR_TIME_ZONE = "America/Los_Angeles";
const EVENT_MINUTES = { "Evaluation call": 30 };
const BOOKING_ACTIONS = { approve: "approved", decline: "declined" };

// Remembers answered requests so a second click does not email the client again.
// There is no database, so this resets when the server restarts.
const answeredBookings = new Map();

function cleanLine(value, max) {
  return clean(String(value || "").replace(/\s+/g, " "), max);
}

function isRealDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isRealTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function todayPacific() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
}

function formatDate(value) {
  return new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`));
}

function formatTime(value) {
  const [hours, minutes] = value.split(":");
  return `${hours % 12 || 12}:${minutes} ${hours < 12 ? "AM" : "PM"} Pacific`;
}

function parseBooking(body) {
  const booking = {
    service: cleanLine(body.service, 80),
    name: cleanLine(body.name, 100),
    email: clean(body.email, 160).toLowerCase(),
    phone: cleanLine(body.phone, 60),
    dogName: cleanLine(body.dog_name, 100),
    dogDetails: cleanLine(body.dog_details, 160),
    message: clean(body.message, 3000)
  };

  if (!booking.name || !booking.email || !booking.dogName || !booking.service) {
    return { error: "Please fill out all required fields." };
  }
  if (!BOOKING_EMAIL_RE.test(booking.email)) return { error: "Please enter a valid email address." };
  if (!BOOKING_SERVICES.has(booking.service)) return { error: "Please choose a valid service." };

  // "Boarding stay" is the name older booking links carry; new requests say "Boarding".
  if (booking.service === "Boarding stay") booking.service = "Boarding";
  if (booking.service === "Boarding") {
    booking.dropoff = clean(body.dropoff_date, 10);
    booking.dropoffTime = clean(body.dropoff_time, 5);
    booking.pickup = clean(body.pickup_date, 10);
    booking.pickupTime = clean(body.pickup_time, 5);
    if (!isRealDate(booking.dropoff) || !isRealTime(booking.dropoffTime) || !isRealDate(booking.pickup) || !isRealTime(booking.pickupTime)) {
      return { error: "Please choose drop-off and pick-up dates and times." };
    }
    if (booking.dropoff < todayPacific()) return { error: "Please choose a drop-off date that has not passed." };
    if (`${booking.pickup}T${booking.pickupTime}` <= `${booking.dropoff}T${booking.dropoffTime}`) {
      return { error: "Please choose a pick-up date and time after drop-off." };
    }
  } else {
    booking.date = clean(body.preferred_date, 10);
    booking.time = clean(body.preferred_time, 5);
    if (!isRealDate(booking.date) || !isRealTime(booking.time)) {
      return { error: "Please choose a preferred date and time." };
    }
    if (booking.date < todayPacific()) return { error: "Please choose a date that has not passed." };
    if (booking.service === "Lesson") booking.dogDetails = "";
  }

  return { booking };
}

function formatBoardingWhen(date, time) {
  return time ? `${formatDate(date)} at ${formatTime(time)}` : formatDate(date);
}

function bookingRows(booking) {
  const when = booking.service === "Boarding" || booking.service === "Boarding stay"
    ? [["Drop-off", formatBoardingWhen(booking.dropoff, booking.dropoffTime)], ["Pick-up", formatBoardingWhen(booking.pickup, booking.pickupTime)]]
    : [["Date", formatDate(booking.date)], ["Time", formatTime(booking.time)]];
  return [
    ["Service", booking.service],
    ...when,
    ["Dog", `${booking.dogName}${booking.dogDetails ? ` - ${booking.dogDetails}` : ""}`]
  ];
}

function notesLabel(booking) {
  return booking.service === "Lesson" ? "What do you want to work on" : "Anything else I should know";
}

function rowsText(rows) {
  return rows.map(([label, value]) => `${label}: ${value}`).join("\n");
}

// Email apps ignore stylesheets, so these repeat the values from public/assets/css/style.css.
const EMAIL = {
  cream: "#FBF7EC",
  card: "#FFFDF8",
  sand: "#E9E1C4",
  sage: "#8A9683",
  plum: "#4A3A6B",
  brown: "#7B4331",
  head: "'Quicksand','Nunito','Trebuchet MS',Arial,sans-serif",
  body: "'Poppins','Segoe UI',Helvetica,Arial,sans-serif"
};

function emailText(content) {
  return `<p style="margin:0 0 18px;font-family:${EMAIL.body};font-size:16px;line-height:1.7;color:${EMAIL.plum};">${content}</p>`;
}

function emailButton(label, href, primary) {
  const fill = primary ? EMAIL.sage : EMAIL.card;
  const text = primary ? "#FFFFFF" : EMAIL.plum;
  const border = primary ? EMAIL.sage : EMAIL.plum;
  return `<td bgcolor="${fill}" style="border-radius:999px;background-color:${fill};border:2px solid ${border};"><a href="${href}" style="display:inline-block;padding:13px 26px;border-radius:999px;font-family:${EMAIL.head};font-size:17px;line-height:1.2;font-weight:700;color:${text};text-decoration:none;">${label}</a></td>`;
}

function emailHtml(content) {
  return `<!DOCTYPE html>
<html lang="en" style="color-scheme:light only;">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;600&family=Quicksand:wght@700&display=swap" rel="stylesheet">
<style>:root{color-scheme:light only;supported-color-schemes:light only;}</style>
</head>
<body style="margin:0;padding:0;background-color:${EMAIL.cream};color-scheme:light only;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${EMAIL.cream}" style="background-color:${EMAIL.cream};">
<tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
<tr><td align="center" style="padding:0 0 22px;">
<img src="${siteUrl()}/assets/brand/wordmark-sm.png" width="210" alt="Wildflower Canines" style="display:block;width:210px;max-width:100%;height:auto;border:0;font-family:${EMAIL.head};font-size:24px;font-weight:700;color:${EMAIL.plum};">
</td></tr>
<tr><td bgcolor="${EMAIL.card}" style="padding:30px 24px 14px;background-color:${EMAIL.card};border:1px solid ${EMAIL.sand};border-radius:24px;">
${content}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

function rowsHtml(rows) {
  const cell = `padding:11px 0;border-bottom:1px solid ${EMAIL.sand};font-size:15px;line-height:1.6;text-align:left;vertical-align:top;`;
  return [
    `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;margin:0 0 24px;border-top:1px solid ${EMAIL.sand};">`,
    ...rows.map(([label, value]) => `<tr><th align="left" valign="top" width="34%" style="${cell}padding-right:14px;font-family:${EMAIL.head};font-weight:700;color:${EMAIL.brown};">${escHtml(label)}</th><td valign="top" style="${cell}font-family:${EMAIL.body};color:${EMAIL.plum};word-break:break-word;">${escHtml(value).replace(/\n/g, "<br>")}</td></tr>`),
    "</table>"
  ].join("");
}

function notifyEmail() {
  return process.env.NOTIFY_EMAIL || "wildflowercanines@gmail.com";
}

function sendBookingMail(message) {
  const fromEmail = process.env.MAIL_FROM || process.env.GMAIL_USER || process.env.SMTP_USER;
  if (!fromEmail) throw new Error("MAIL_FROM, GMAIL_USER, or SMTP_USER must be set.");
  return getMailer().sendMail({
    from: { name: process.env.MAIL_FROM_NAME || "Wildflower Canines", address: fromEmail },
    ...message
  });
}

function sendClientMail(booking, subject, paragraphs) {
  const rows = bookingRows(booking);
  const [intro, ...rest] = [`Hi ${booking.name},`, ...paragraphs];
  return sendBookingMail({
    to: { name: "", address: booking.email },
    replyTo: notifyEmail(),
    subject,
    text: [intro, rest[0], rowsText(rows), ...rest.slice(1), "Wildflower Canines"].join("\n\n"),
    html: emailHtml([
      emailText(escHtml(intro)),
      emailText(escHtml(rest[0])),
      rowsHtml(rows),
      ...rest.slice(1).map((line) => emailText(escHtml(line))),
      emailText("Wildflower Canines")
    ].join(""))
  });
}

function approvalSecret() {
  return String(process.env.BOOKING_APPROVAL_SECRET || "").trim();
}

function sign(payload) {
  return crypto.createHmac("sha256", approvalSecret()).update(payload).digest();
}

function privateKey() {
  return crypto.createHmac("sha256", approvalSecret()).update("booking-private-details").digest();
}

function encryptPrivate(details) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", privateKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(details), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

function decryptPrivate(value) {
  const data = Buffer.from(value, "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", privateKey(), data.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8"));
}

function createBookingToken(action, id, booking) {
  const { message, phone, plan, ...details } = booking;
  // The calendar event needs the phone and notes, and a lesson plan holds the address.
  // They are encrypted because link URLs end up in server logs, and the notes are capped
  // to keep the URL a safe length.
  if (action === "approve") {
    const notes = message.length > BOOKING_LINK_NOTES_MAX
      ? `${message.slice(0, BOOKING_LINK_NOTES_MAX)}... (full notes are in the booking email)`
      : message;
    details.private = encryptPrivate({ phone, message: notes, plan });
  }
  const exp = Date.now() + BOOKING_LINK_DAYS * 24 * 60 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ action, id, exp, booking: details })).toString("base64url");
  return `${payload}.${sign(payload).toString("base64url")}`;
}

function readBookingToken(token, action) {
  if (!approvalSecret()) return { status: 503, error: "Approve and decline links are turned off right now." };

  const invalid = { status: 400, error: "This link is not valid. Please use the original link from the booking email." };
  const [payload, signature, extra] = String(token || "").split(".");
  if (!payload || !signature || extra !== undefined) return invalid;

  const given = Buffer.from(signature, "base64url");
  const expected = sign(payload);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return invalid;

  const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (data.action !== action) return invalid;
  if (Date.now() > data.exp) {
    return { status: 410, error: "This link has expired. Please email the client directly.", expired: data };
  }
  return { data };
}

function serviceAccount() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON.trim();
  let key;
  try {
    key = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    // JSON.parse errors quote their input, which would put part of the key in the logs.
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON or base64-encoded JSON.");
  }
  if (!key || !key.client_email || !key.private_key) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.");
  }
  return key;
}

async function googleAccessToken() {
  const key = serviceAccount();
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/calendar.events",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  })}`;
  const signature = crypto.createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`
    }),
    signal: AbortSignal.timeout(10000)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`Google sign-in failed (${res.status}): ${json.error_description || json.error || "no access token"}`);
  }
  return json.access_token;
}

function addToDate(date, time, minutes) {
  const moved = new Date(`${date}T${time}:00Z`);
  moved.setUTCMinutes(moved.getUTCMinutes() + minutes);
  return moved.toISOString().slice(0, 19);
}

function calendarEvent(id, booking) {
  const { phone, message } = booking.private ? decryptPrivate(booking.private) : {};
  const rows = [
    ["Service", booking.service],
    ["Dog", booking.dogName],
    ["Client", booking.name],
    ["Email", booking.email],
    ["Phone", phone],
    ["Breed & age", booking.dogDetails],
    [notesLabel(booking), message]
  ].filter(([, value]) => value);

  // Google treats an all-day event's end date as exclusive.
  const times = booking.dropoff
    ? booking.dropoffTime && booking.pickupTime
      ? {
          start: { dateTime: `${booking.dropoff}T${booking.dropoffTime}:00`, timeZone: CALENDAR_TIME_ZONE },
          end: { dateTime: `${booking.pickup}T${booking.pickupTime}:00`, timeZone: CALENDAR_TIME_ZONE }
        }
      : { start: { date: booking.dropoff }, end: { date: addToDate(booking.pickup, "00:00", 24 * 60).slice(0, 10) } }
    : {
        start: { dateTime: `${booking.date}T${booking.time}:00`, timeZone: CALENDAR_TIME_ZONE },
        end: { dateTime: addToDate(booking.date, booking.time, EVENT_MINUTES[booking.service]), timeZone: CALENDAR_TIME_ZONE }
      };

  return {
    // A fixed ID per booking lets Google reject a repeat approval instead of adding it twice.
    id: id.replace(/-/g, ""),
    summary: `${booking.service}: ${booking.dogName} (${booking.name})`,
    description: rowsText(rows),
    ...times
  };
}

async function addToCalendar(id, booking) {
  const calendarId = String(process.env.GOOGLE_CALENDAR_ID || "").trim();
  if (!calendarId || !String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "").trim()) {
    return "Google Calendar isn't configured yet, so no event was added.";
  }

  try {
    const event = calendarEvent(id, booking);
    const token = await googleAccessToken();
    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(10000)
    });
    if (res.status === 409) return "This booking was already added to Google Calendar.";
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(`Google Calendar returned ${res.status}: ${(json.error && json.error.message) || "unknown error"}`);
    }
    return "The event was added to Google Calendar.";
  } catch (err) {
    console.error("calendar event failed:", err);
    return "The calendar event could not be added, so please add it to Google Calendar yourself.";
  }
}

// Taken from config, never the request's Host header, so a forged request cannot
// put another site's address into Bri's signed links.
function siteUrl() {
  return (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
}

function sendPage(res, status, title, content, mainClass = "section notfound") {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" });
  return res.status(status).send(`<!DOCTYPE html>
<html lang="en" style="color-scheme:light only;">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escHtml(title)} | Wildflower Canines</title>
  <meta name="theme-color" content="#FBF7EC">
  <meta name="color-scheme" content="light only">
  <meta name="supported-color-schemes" content="light only">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600&family=Quicksand:wght@500;600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/assets/css/style.css">
</head>
<body>
  <main class="${mainClass}">
    <div class="container narrow">
      <div class="form-card">
        <img src="/assets/brand/logo-wreath-sm.png" alt="Wildflower Canines logo">
        <h1>${escHtml(title)}</h1>
        ${content}
      </div>
    </div>
  </main>
</body>
</html>`);
}

function sendNote(res, status, title, note) {
  return sendPage(res, status, title, `<p class="lead center">${escHtml(note)}</p>`);
}

app.post("/api/booking", async (req, res) => {
  const accepted = () => {
    if (wantsJson(req)) return res.json({ ok: true });
    return sendNote(res, 200, "Your request is on its way.", "Bri will review it personally and email you once it's approved.");
  };

  try {
    const body = req.body || {};

    // Honeypot: pretend success for bots so they do not learn the field worked.
    if (body._honey) return accepted();

    const { booking, error } = parseBooking(body);
    if (error) return sendError(req, res, 400, error);

    const rows = [
      ...bookingRows(booking),
      ["Name", booking.name],
      ["Email", booking.email],
      ["Phone", booking.phone || "-"],
      [notesLabel(booking), booking.message || "-"]
    ];

    let text = "Approve and Decline links are turned off. Reply to this email to answer the client.";
    let html = emailText(text);
    if (approvalSecret()) {
      const id = crypto.randomUUID();
      const link = (action) => `${siteUrl()}/api/booking/${action}?token=${createBookingToken(action, id, booking)}`;
      const approve = link("approve");
      const decline = link("decline");
      const note = booking.service === "Lesson"
        ? `Approve lets you add a location and review before the client is emailed. Decline emails the client right away. Links work for ${BOOKING_LINK_DAYS} days. Once approved, use the Approve link to change or cancel the lesson.`
        : `Either link emails the client right away. Links work for ${BOOKING_LINK_DAYS} days.`;
      text = `Approve: ${approve}\n\nDecline: ${decline}\n\n${note}`;
      html = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;"><tr>${emailButton("Approve", approve, true)}<td width="12" style="width:12px;font-size:0;">&nbsp;</td>${emailButton("Decline", decline, false)}</tr></table>${emailText(note)}`;
    }

    await sendBookingMail({
      to: notifyEmail(),
      replyTo: { name: booking.name, address: booking.email },
      subject: `New ${booking.service.toLowerCase()} request from ${booking.name} about ${booking.dogName}`,
      text: `${rowsText(rows)}\n\n${text}`,
      html: emailHtml(rowsHtml(rows) + html)
    });

    // Bri already has the request, so a failure here must not make the client send it again.
    try {
      await sendClientMail(booking, "We received your request - Wildflower Canines", [
        "Thank you for reaching out. Here is what you asked for:",
        "This is not a confirmed booking yet. Bri reviews every request personally and will email you once it's approved."
      ]);
    } catch (err) {
      console.error("booking confirmation email failed:", err);
    }

    return accepted();
  } catch (err) {
    console.error("booking request failed:", err);
    return sendError(req, res, 500, "Something went wrong sending your request. Please try again in a moment.");
  }
});

const lessons = createLessons({
  clean, cleanLine, escHtml, isRealDate, isRealTime, todayPacific, formatDate, formatTime,
  addToDate, notesLabel, rowsText, readBookingToken, createBookingToken, decryptPrivate,
  googleAccessToken, sendPage, sendNote, sendBookingMail, emailText, emailButton, emailHtml,
  notifyEmail, siteUrl, answeredBookings
});

// Email scanners open links on their own, so opening the link only loads a page that
// submits itself. Scanners that just fetch the URL cannot approve or decline anything.
app.get("/api/booking/:action(approve|decline)", async (req, res) => {
  const { action } = req.params;
  if (action === "approve" && await lessons.handle(res, req.query.token)) return;
  const { data, status, error } = readBookingToken(req.query.token, action);
  if (error) return sendNote(res, status, "This link did not work.", error);

  const label = action === "approve" ? "Approve request" : "Decline request";
  return sendPage(res, 200, "One moment...", `<p class="lead center">Emailing ${escHtml(data.booking.name)} about ${escHtml(data.booking.dogName)}.</p>
      <form id="respond" method="POST" action="/api/booking/${action}">
        <input type="hidden" name="token" value="${escHtml(req.query.token)}">
        <noscript><button class="btn${action === "decline" ? " btn--outline" : ""}" type="submit">${label}</button></noscript>
      </form>
      <script>document.getElementById("respond").submit();</script>`);
});

app.post("/api/booking/:action(approve|decline)", async (req, res) => {
  const { action } = req.params;
  if (action === "approve" && await lessons.handle(res, (req.body || {}).token, req.body || {})) return;
  const { data, status, error } = readBookingToken((req.body || {}).token, action);
  if (error) return sendNote(res, status, "This link did not work.", error);

  return lessons.inTurn(data.id, () => answerBooking(res, action, data));
});

async function answerBooking(res, action, { id, booking }) {
  const previous = answeredBookings.get(id);
  if (previous) {
    return sendNote(res, 200, `Already ${previous}.`, `This request was already ${previous}, so no new email was sent. To change your answer, email ${booking.name} at ${booking.email}.`);
  }

  if (booking.service === "Lesson" && await lessons.isOnCalendar(id)) {
    return sendNote(res, 200, "Already approved.", "This lesson is on your calendar, so no email was sent. To cancel it, open the Approve link instead.");
  }

  answeredBookings.set(id, BOOKING_ACTIONS[action]);
  try {
    if (action === "approve") {
      await sendClientMail(booking, "Your request is approved - Wildflower Canines", [
        "Good news! Bri approved your request:"
      ]);
    } else {
      await sendClientMail(booking, "About your request - Wildflower Canines", [
        "Thank you for thinking of Wildflower Canines. Unfortunately, Bri is not able to take this request:",
        "If another time could work, reply to this email and we can look at other options."
      ]);
    }
  } catch (err) {
    answeredBookings.delete(id);
    console.error(`booking ${action} email failed:`, err);
    return sendNote(res, 500, "The email did not send.", `Please try the link again, or email ${booking.name} at ${booking.email}.`);
  }

  const emailed = `We emailed ${booking.name} at ${booking.email} about ${booking.dogName}.`;
  const note = action === "approve" ? `${emailed} ${await addToCalendar(id, booking)}` : emailed;
  return sendNote(res, 200, `Request ${BOOKING_ACTIONS[action]}.`, note);
}

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.get("/healthz", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`Wildflower Canines running on :${PORT}`);
});
