// Lesson approvals: location step, review, calendar event, and later changes.
//
// There is no database. The Google Calendar event is the record of an approved lesson:
// its ID comes from the booking, and its private properties say what the client was last
// emailed. So the event is always saved before the client is emailed.

const crypto = require("crypto");

const TIME_ZONE = "America/Los_Angeles";
const DEFAULT_MINUTES = 60;
const LENGTHS = [30, 45, 60, 75, 90, 120];
const LOCATION_MAX = 300;
const LOCATION_NAME_MAX = 60;
const NOTES_MAX = 500;
const SAVED_MAX = 60;

const hash = (value) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

// Holds saved locations, dated far in the past so it stays out of sight.
const SAVED_EVENT_ID = hash("wildflower-saved-locations");

module.exports = function createLessons(deps) {
  const {
    clean, cleanLine, escHtml, isRealDate, isRealTime, todayPacific, formatDate, formatTime,
    addToDate, notesLabel, rowsText, readBookingToken, createBookingToken, decryptPrivate,
    googleAccessToken, sendPage, sendNote, sendBookingMail, emailText, emailButton, emailHtml,
    notifyEmail, siteUrl, answeredBookings
  } = deps;

  // ---------- Google Calendar ----------

  let cachedToken = { value: "", until: 0 };

  function calendarId() {
    return String(process.env.GOOGLE_CALENDAR_ID || "").trim();
  }

  async function google(method, path, { body, etag, query } = {}) {
    if (!calendarId() || !String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "").trim()) {
      throw Object.assign(new Error("Google Calendar is not configured."), { unconfigured: true });
    }
    if (Date.now() > cachedToken.until) {
      cachedToken = { value: await googleAccessToken(), until: Date.now() + 50 * 60 * 1000 };
    }
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId())}/events${path}${query ? `?${new URLSearchParams(query)}` : ""}`;
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${cachedToken.value}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(etag ? { "If-Match": etag } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000)
    });
    if (res.status === 204) return null;
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) cachedToken = { value: "", until: 0 };
      const reason = (json.error && json.error.message) || "unknown error";
      throw Object.assign(new Error(`Google Calendar returned ${res.status}: ${reason}`), { status: res.status });
    }
    return json;
  }

  const eventId = (id) => id.replace(/-/g, "");

  async function getEvent(key) {
    try {
      return await google("GET", `/${key}`);
    } catch (err) {
      if (err.status === 404) return null;
      if (err.status === 410) return { status: "cancelled" };
      throw err;
    }
  }

  const isCancelled = (event) => Boolean(event) && event.status === "cancelled";
  const props = (event) => (event.extendedProperties && event.extendedProperties.private) || {};

  // Retries when someone else changed the event between the read and the write.
  async function updateProps(key, changes) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const event = await google("GET", `/${key}`);
        return await google("PATCH", `/${key}`, {
          etag: event.etag,
          body: { extendedProperties: { private: { ...props(event), ...changes } } }
        });
      } catch (err) {
        if (attempt === 3) throw err;
      }
    }
  }

  function pacificParts(value) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
    }).formatToParts(new Date(value)).map(({ type, value: part }) => [type, part]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  }

  // The second pass corrects times close to a daylight saving change.
  function pacificInstant(date, time) {
    const wanted = Date.parse(`${date}T${time}:00Z`);
    let instant = wanted;
    for (let pass = 0; pass < 2; pass += 1) {
      const shown = pacificParts(instant);
      instant += wanted - Date.parse(`${shown.date}T${shown.time}:00Z`);
    }
    return instant;
  }

  function eventPlan(event, booking) {
    const notes = props(event).wfNotes || "";
    const location = event.location || "";
    if (!event.start || !event.start.dateTime) {
      return { date: (event.start && event.start.date) || booking.date, time: booking.time, minutes: DEFAULT_MINUTES, location, notes };
    }
    const minutes = Math.round((Date.parse(event.end.dateTime) - Date.parse(event.start.dateTime)) / 60000);
    return { ...pacificParts(event.start.dateTime), minutes, location, notes };
  }

  const fingerprint = (plan) => hash(JSON.stringify([plan.date, plan.time, plan.minutes, plan.location, plan.notes]));

  function planTimes(plan) {
    return {
      start: { dateTime: `${plan.date}T${plan.time}:00`, timeZone: TIME_ZONE },
      end: { dateTime: addToDate(plan.date, plan.time, plan.minutes), timeZone: TIME_ZONE }
    };
  }

  const notesLine = (notes) => (notes ? `Notes for client: ${notes}` : "");

  function newEvent(id, booking, plan, emailed) {
    const rows = [
      ["Phone", booking.phone],
      ["Email", booking.email],
      ["Dog", booking.dogName],
      ["Lesson type", booking.service],
      ["Breed & age", booking.dogDetails],
      [notesLabel(booking), booking.message]
    ].filter(([, value]) => value);
    return {
      id: eventId(id),
      summary: `Lesson: ${booking.name} + ${booking.dogName}`,
      location: plan.location,
      description: [rowsText(rows), notesLine(plan.notes)].filter(Boolean).join("\n"),
      visibility: "private",
      reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 1440 }, { method: "popup", minutes: 60 }] },
      extendedProperties: { private: { wfBooking: id, wfNotes: plan.notes, wfEmailed: emailed ? fingerprint(plan) : "", wfSending: "" } },
      ...planTimes(plan)
    };
  }

  // Changes only what the form controls, so anything Bri typed into the event stays.
  function eventChanges(event, plan) {
    const before = notesLine(props(event).wfNotes);
    const after = notesLine(plan.notes);
    let description = event.description || "";
    if (before !== after) {
      description = before && description.includes(before)
        ? description.replace(before, () => after).trim()
        : [description, after].filter(Boolean).join("\n");
    }
    const { start, end } = planTimes(plan);
    return {
      start: { ...start, date: null },
      end: { ...end, date: null },
      location: plan.location,
      description,
      extendedProperties: { private: { ...props(event), wfNotes: plan.notes } }
    };
  }

  async function findOverlaps(id, plan) {
    const start = pacificInstant(plan.date, plan.time);
    try {
      const list = await google("GET", "", {
        query: {
          timeMin: new Date(start).toISOString(),
          timeMax: new Date(start + plan.minutes * 60000).toISOString(),
          singleEvents: "true",
          maxResults: "50"
        }
      });
      const events = (list.items || []).filter((item) =>
        item.id !== eventId(id) && item.status !== "cancelled" && item.eventType !== "workingLocation");
      return {
        calendar: list.summary || calendarId(),
        key: events.length ? hash(events.map((item) => item.id).sort().join()) : "",
        events: events.map((item) => {
          const title = item.summary || "Busy";
          if (!item.start.dateTime) return `${title} (all day)`;
          const clock = (value) => formatTime(pacificParts(value).time).replace(" Pacific", "");
          return `${title} (${clock(item.start.dateTime)} to ${clock(item.end.dateTime)})`;
        })
      };
    } catch (err) {
      console.error("calendar overlap check failed:", err);
      return { failed: true, key: "unchecked", events: [] };
    }
  }

  // ---------- Saved locations ----------

  async function savedLocations() {
    const event = await getEvent(SAVED_EVENT_ID);
    const entries = event && !isCancelled(event)
      ? Object.entries(props(event)).map(([key, value]) => ({ key, ...JSON.parse(value) }))
      : [];
    return { event, entries: entries.sort((a, b) => (a.name || a.address).localeCompare(b.name || b.address)) };
  }

  async function listLocations() {
    try {
      return (await savedLocations()).entries;
    } catch (err) {
      console.error("saved locations could not be read:", err);
      return [];
    }
  }

  async function changeLocations(change) {
    for (let attempt = 1; ; attempt += 1) {
      const { event, entries } = await savedLocations();
      const next = change(entries);
      if (next.length > SAVED_MAX) throw new Error(`Only ${SAVED_MAX} locations can be saved.`);
      const body = {
        id: SAVED_EVENT_ID,
        status: "confirmed",
        summary: "Saved lesson locations (used by the website, please keep)",
        start: { date: "2000-01-01" },
        end: { date: "2000-01-02" },
        transparency: "transparent",
        visibility: "private",
        reminders: { useDefault: false, overrides: [] },
        extendedProperties: { private: Object.fromEntries(next.map(({ key, name, address }) => [key, JSON.stringify({ name, address })])) }
      };
      try {
        if (!event) await google("POST", "", { body });
        else await google("PUT", `/${SAVED_EVENT_ID}`, { body, etag: event.etag });
        return;
      } catch (err) {
        if (attempt === 3 || ![409, 412].includes(err.status)) throw err;
      }
    }
  }

  // A failure here must not affect the approval itself.
  async function rememberLocation(address, name) {
    const key = `loc${hash(address.toLowerCase())}`;
    try {
      await changeLocations((entries) => [...entries.filter((entry) => entry.key !== key), { key, name, address }]);
      return "";
    } catch (err) {
      console.error("location could not be saved:", err);
      return "The location could not be added to your saved list.";
    }
  }

  // ---------- Client emails ----------

  const mapLink = (address) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;

  function sendLessonMail(booking, plan, isUpdate) {
    const when = `${formatDate(plan.date)} at ${formatTime(plan.time)}`;
    const intro = isUpdate
      ? `Hi ${booking.name}, your lesson details have changed. Your lesson is now set for ${when}.`
      : `Hi ${booking.name}, you're approved! Your lesson is set for ${when}.`;
    const closing = "Reply if you have any questions. See you soon!";
    const link = mapLink(plan.location);
    return sendBookingMail({
      to: { name: "", address: booking.email },
      replyTo: notifyEmail(),
      subject: isUpdate ? "Your lesson has changed - Wildflower Canines" : "Your request is approved - Wildflower Canines",
      text: [intro, `Location: ${plan.location}\n${link}`, plan.notes, closing].filter(Boolean).join("\n\n"),
      html: emailHtml([
        emailText(escHtml(intro)),
        emailText(`<strong>Location:</strong> <a href="${escHtml(link)}" style="color:#4A3A6B;text-decoration:underline;">${escHtml(plan.location)}</a>`),
        plan.notes ? emailText(escHtml(plan.notes).replace(/\n/g, "<br>")) : "",
        emailText(escHtml(closing))
      ].join(""))
    });
  }

  function cancelMailParts(booking, plan) {
    const when = `${formatDate(plan.date)} at ${formatTime(plan.time)}`;
    return {
      subject: "Your lesson has been canceled - Wildflower Canines",
      lines: [
        `Hi ${booking.name}, your lesson on ${when} has been canceled.`,
        "Reply to this email if you'd like to reschedule for another time.",
        "Wildflower Canines"
      ]
    };
  }

  function sendCancelMail(booking, plan) {
    const { subject, lines } = cancelMailParts(booking, plan);
    return sendBookingMail({
      to: { name: "", address: booking.email },
      replyTo: notifyEmail(),
      subject,
      text: lines.join("\n\n"),
      html: emailHtml(lines.map((line) => emailText(escHtml(line))).join(""))
    });
  }

  // Covers the case where the email went out but Google would not record that it did.
  const sentHere = new Map();

  function emailStatus(id, event, plan) {
    const saved = props(event);
    const current = fingerprint(plan);
    if (saved.wfEmailed === current || sentHere.get(id) === current) return "current";
    if (saved.wfSending === current) return "uncertain";
    if (saved.wfBooking && !saved.wfEmailed && !sentHere.has(id)) return "never";
    return "changed";
  }

  // Marks the event before sending. If the server stops midway, the next visit asks Bri
  // what happened instead of guessing and emailing the client twice.
  async function emailClient(id, booking, event) {
    const plan = eventPlan(event, booking);
    const current = fingerprint(plan);
    // Lessons approved before this flow existed have no wfBooking, and were emailed back then.
    const isUpdate = Boolean(props(event).wfEmailed) || !props(event).wfBooking || sentHere.has(id);
    await google("PATCH", `/${event.id}`, {
      etag: event.etag,
      body: { extendedProperties: { private: { ...props(event), wfSending: current } } }
    });
    try {
      await sendLessonMail(booking, plan, isUpdate);
    } catch (err) {
      console.error("lesson email failed:", err);
      await updateProps(event.id, { wfSending: "" }).catch((e) => console.error("lesson email state not saved:", e));
      return false;
    }
    sentHere.set(id, current);
    await updateProps(event.id, { wfEmailed: current, wfSending: "" }).catch((e) => console.error("lesson email state not saved:", e));
    return true;
  }

  // ---------- Pages ----------

  const field = (name, value) => `<input type="hidden" name="${name}" value="${escHtml(value)}">`;
  const button = (step, label, outline) => `<button class="btn${outline ? " btn--outline" : ""}" type="submit" name="step" value="${step}"${outline ? " formnovalidate" : ""}>${label}</button>`;
  const notice = (text, kind) => (text ? `<div class="lesson-note${kind ? ` lesson-note--${kind}` : ""}" role="status">${text}</div>` : "");
  const lengthText = (minutes) => {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return [hours && `${hours} hour${hours > 1 ? "s" : ""}`, rest && `${rest} minutes`].filter(Boolean).join(" ") || "0 minutes";
  };

  function form(token, inner) {
    return `<form class="lesson-form" method="POST" action="/api/booking/approve">${field("token", token)}${inner}</form>`;
  }

  function planFields(plan, extra = {}) {
    return Object.entries({ date: plan.date, time: plan.time, minutes: plan.minutes, location: plan.location, notes: plan.notes, ...extra })
      .map(([name, value]) => field(name, value || "")).join("");
  }

  function details(rows) {
    return `<dl class="lesson-details">${rows.filter(([, value]) => value).map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
  }

  function planRows(booking, plan) {
    return [
      ["Client", escHtml(booking.name)],
      ["Dog", escHtml(booking.dogName)],
      ["Date", escHtml(formatDate(plan.date))],
      ["Time", escHtml(formatTime(plan.time))],
      ["Length", escHtml(lengthText(plan.minutes))],
      ["Location", plan.location ? `${escHtml(plan.location)}<br><a href="${escHtml(mapLink(plan.location))}" target="_blank" rel="noopener">Check on map</a>` : "Not set"],
      ["Notes", escHtml(plan.notes).replace(/\n/g, "<br>")]
    ];
  }

  // Stops a second tap while the first is still working. The button must stay enabled
  // until the browser has read its value, hence the timeout.
  const SUBMIT_SCRIPT = `<script>
document.querySelectorAll(".lesson-form").forEach(function (form) {
  form.addEventListener("submit", function () {
    setTimeout(function () { document.querySelectorAll(".lesson-form button").forEach(function (b) { b.disabled = true; }); }, 0);
  });
});
window.addEventListener("pageshow", function () {
  document.querySelectorAll(".lesson-form button").forEach(function (b) { b.disabled = false; });
});
var saved = document.getElementById("saved");
if (saved) saved.addEventListener("change", function () {
  if (saved.value) document.getElementById("location").value = saved.value;
});
if (saved) document.getElementById("location").addEventListener("input", function () { saved.value = ""; });
</script>`;

  const page = (res, title, content, status = 200) => sendPage(res, status, title, content + SUBMIT_SCRIPT, "section lesson-page");

  async function showForm(res, ctx, plan, { etag = "", error = "", message = "", saveLocation = "", locationName = "" } = {}) {
    const { booking, token } = ctx;
    const saved = await listLocations();
    const lengths = [...new Set([...LENGTHS, plan.minutes])].sort((a, b) => a - b);
    const when = etag
      ? `<div class="form-grid">
          <div class="field"><label for="date">Date</label><input id="date" name="date" type="date" min="${todayPacific()}" value="${escHtml(plan.date)}" required></div>
          <div class="field"><label for="time">Time <span class="opt">(Pacific)</span></label><input id="time" name="time" type="time" value="${escHtml(plan.time)}" required></div>
        </div>`
      : `${field("date", plan.date)}${field("time", plan.time)}<p class="lesson-when">${escHtml(booking.name)} and ${escHtml(booking.dogName)}<br>${escHtml(formatDate(plan.date))} at ${escHtml(formatTime(plan.time))}</p>`;
    const picker = saved.length
      ? `<div class="field"><label for="saved">Saved locations</label><select id="saved" name="saved"><option value="">Choose one, or type below</option>${saved.map(({ name, address }) => `<option value="${escHtml(address)}"${address === plan.location ? " selected" : ""}>${escHtml(name ? `${name} - ${address}` : address)}</option>`).join("")}</select></div>`
      : "";
    const remove = saved.length
      ? form(token, `${planFields(plan, { etag })}<details class="lesson-more"><summary>Remove a saved location</summary>${saved.map(({ key, name, address }) => `<div class="lesson-remove"><span>${escHtml(name || address)}</span><button class="btn btn--outline btn--sm" type="submit" name="remove" value="${escHtml(key)}" aria-label="Remove ${escHtml(name || address)}">Remove</button></div>`).join("")}</details>`)
      : "";
    return page(res, etag ? "Change this lesson" : "Where will you meet?", `
      ${notice(escHtml(error), "warn")}${notice(escHtml(message))}
      ${form(token, `${field("etag", etag)}${when}
        ${picker}
        <div class="field"><label for="location">Address</label><input id="location" name="location" type="text" maxlength="${LOCATION_MAX}" autocomplete="off" placeholder="Street, city, state" value="${escHtml(plan.location)}"${saved.length ? "" : " required"}></div>
        <label class="lesson-check"><input type="checkbox" name="saveLocation" value="1"${saveLocation ? " checked" : ""}> Save this location for next time</label>
        <div class="field"><label for="locationName">Name for saved location <span class="opt">(optional)</span></label><input id="locationName" name="locationName" type="text" maxlength="${LOCATION_NAME_MAX}" placeholder="e.g. Sunset Park" value="${escHtml(locationName)}"></div>
        <div class="field"><label for="minutes">Lesson length</label><select id="minutes" name="minutes">${lengths.map((n) => `<option value="${n}"${n === plan.minutes ? " selected" : ""}>${lengthText(n)}</option>`).join("")}</select></div>
        <div class="field"><label for="notes">Notes for the client <span class="opt">(optional)</span></label><textarea id="notes" name="notes" maxlength="${NOTES_MAX}" placeholder="Parking, where to meet">${escHtml(plan.notes)}</textarea></div>
        <div class="lesson-actions">${button("review", "Review")}${etag ? button("open", "Back", true) : ""}</div>`)}
      ${remove}`, error ? 400 : 200);
  }

  function showReview(res, ctx, plan, overlaps, { etag, saveLocation, locationName, alert }) {
    const { booking, token } = ctx;
    const warnings = [
      overlaps.failed && "Your calendar could not be checked for overlaps.",
      overlaps.events.length && `<strong>This overlaps something on your calendar:</strong><ul>${overlaps.events.map((text) => `<li>${escHtml(text)}</li>`).join("")}</ul>`,
      pacificInstant(plan.date, plan.time) < Date.now() && "This date and time has already passed."
    ].filter(Boolean).map((text) => notice(text, "warn")).join("");
    const actions = etag
      ? `${button("saveAndEmail", "Save and email client")}${button("save", "Save without emailing", true)}`
      : button("confirm", "Confirm and Send");
    return page(res, etag ? "Review changes" : "Review and send", `
      ${notice(escHtml(alert), "warn")}${warnings}
      ${details(planRows(booking, plan))}
      ${overlaps.calendar ? `<p class="lesson-small">Checked against calendar: ${escHtml(overlaps.calendar)}</p>` : ""}
      ${form(token, `${planFields(plan, { etag, saveLocation, locationName, seen: overlaps.key })}
        <div class="lesson-actions">${actions}${button("edit", "Change details", true)}</div>`)}`);
  }

  function showManage(res, ctx, event, { message = "", warning = "" } = {}) {
    const { id, booking, token } = ctx;
    const plan = eventPlan(event, booking);
    const status = emailStatus(id, event, plan);
    const first = escHtml(booking.name);
    const state = {
      current: notice(`${first} has been emailed these details.`),
      never: notice(`<strong>${first} has not been emailed yet.</strong> The lesson is on your calendar.`, "warn"),
      changed: notice(plan.location
        ? `${first} has not been emailed these latest details.`
        : `This lesson has no location yet. Tap "Change lesson" to add one and email ${first}.`, "warn"),
      uncertain: notice(`<strong>We can't tell if the last email to ${first} went out.</strong> Check your Sent folder before sending it again.`, "warn")
    }[status];
    const emailActions = !plan.location ? "" : {
      current: "",
      never: button("email", "Email client"),
      changed: button("email", "Send client an update"),
      uncertain: `${button("markSent", "It was sent")}${button("email", "Send it again", true)}`
    }[status];
    return page(res, status === "never" ? "Saved, not sent" : "Lesson approved", `
      ${notice(escHtml(message))}${notice(escHtml(warning), "warn")}${state}
      ${details([...planRows(booking, plan), ["Phone", escHtml(booking.phone)], ["Email", escHtml(booking.email)]])}
      ${form(token, `${field("etag", event.etag)}
        <div class="lesson-actions">${emailActions}${button("change", "Change lesson", Boolean(emailActions))}${button("askCancel", "Cancel lesson", true)}</div>`)}
      <p class="lesson-small">To get back here, open the Approve link in the booking email again.</p>`);
  }

  function calendarProblem(err) {
    if (err.unconfigured) return "Google Calendar isn't set up on the website yet.";
    if (err.status === 403) return "Google refused access. Check that the calendar is shared with the website's service account with \"Make changes to events\".";
    if (err.status === 404) return "Google could not find the calendar. Check the calendar ID and that it is shared with the website.";
    return "Google Calendar did not respond as expected.";
  }

  function showNotSaved(res, ctx, plan, err, extra) {
    return page(res, "Not on your calendar yet", `
      ${notice(`<strong>The calendar save failed, and ${escHtml(ctx.booking.name)} has not been emailed.</strong> ${escHtml(calendarProblem(err))}`, "warn")}
      ${details(planRows(ctx.booking, plan))}
      ${form(ctx.token, `${planFields(plan, extra)}
        <div class="lesson-actions">${button("confirm", "Try again")}${button("emailOnly", "Email client without calendar", true)}</div>`)}
      <p class="lesson-small">If you already approved this lesson earlier, don't email without the calendar. The client would get a second email.</p>`, 502);
  }

  function showEmailedOnly(res, token, booking, plan, { err, status = 200 } = {}) {
    return page(res, "Emailed, not on calendar", `
      ${notice(`<strong>${escHtml(booking.name)} has been emailed, but the lesson is not on your calendar.</strong> ${err ? escHtml(calendarProblem(err)) : ""}`, "warn")}
      ${details(planRows(booking, plan))}
      ${form(token, `<div class="lesson-actions">${button("addEvent", "Add to calendar")}</div>`)}
      <p class="lesson-small">This will not email the client again. We also emailed you a link to this page.</p>`, status);
  }

  const showProblem = (res, title, err, ctx) => page(res, title, `
    ${notice(`${escHtml(calendarProblem(err))} No email was sent. Try again to see what is saved.`, "warn")}
    ${form(ctx.token, `<div class="lesson-actions">${button("open", "Try again")}</div>`)}`, 502);

  const showCancelled = (res, booking) => sendNote(res, 200, "Lesson canceled.",
    `The lesson is off your calendar. ${booking.name} was not emailed about this, so please let them know at ${booking.email}.`);

  // Google need not keep a deleted event's details, so a later visit can't tell whether
  // the client was emailed.
  const showAlreadyCancelled = (res) => sendNote(res, 200, "Lesson canceled.",
    "This lesson was already canceled and is off your calendar. No email was sent just now. If you're not sure the client was told, check your Sent folder.");

  // ---------- Steps ----------

  // One step at a time per booking, so a double tap waits and then sees the first result.
  const queues = new Map();
  function inTurn(id, work) {
    const run = (queues.get(id) || Promise.resolve()).then(work);
    const settled = run.catch(() => {});
    queues.set(id, settled);
    settled.then(() => { if (queues.get(id) === settled) queues.delete(id); });
    return run;
  }

  // Lessons emailed while the calendar was down, keyed by booking, until they are added.
  const emailedOnly = new Map();

  function readPlan(body, booking, changing) {
    const plan = {
      date: changing ? clean(body.date, 10) : booking.date,
      time: changing ? clean(body.time, 5) : booking.time,
      minutes: Number(body.minutes || DEFAULT_MINUTES),
      location: cleanLine(body.location, LOCATION_MAX) || cleanLine(body.saved, LOCATION_MAX),
      notes: clean(String(body.notes || "").replace(/\r\n?/g, "\n"), NOTES_MAX)
    };
    let error = "";
    if (!Number.isInteger(plan.minutes) || plan.minutes < 5 || plan.minutes > 24 * 60) {
      plan.minutes = DEFAULT_MINUTES;
      error = "Please choose a lesson length.";
    }
    if (!isRealDate(plan.date) || !isRealTime(plan.time)) {
      plan.date = booking.date;
      plan.time = booking.time;
      error = "Please choose a date and time.";
    } else if (changing && plan.date < todayPacific()) {
      error = "Please choose a date that has not passed.";
    }
    if (!plan.location) error = "Please add a location first.";
    return { plan, error };
  }

  async function approve(res, ctx, plan, extra, allowEmailOnly) {
    const { id, booking } = ctx;
    let event;
    let saveError;
    try {
      event = await getEvent(eventId(id));
      if (isCancelled(event)) return showAlreadyCancelled(res);
      if (event && emailStatus(id, event, eventPlan(event, booking)) !== "never") {
        return showManage(res, ctx, event, { message: "This lesson was already approved, so nothing was sent again." });
      }

      const overlaps = await findOverlaps(id, plan);
      if (overlaps.key && overlaps.key !== extra.seen) {
        return showReview(res, ctx, plan, overlaps, { ...extra, etag: "", alert: "Your calendar changed. Please check again before sending." });
      }

      if (!event) {
        event = await google("POST", "", { body: newEvent(id, booking, plan) });
      } else if (fingerprint(eventPlan(event, booking)) !== fingerprint(plan)) {
        event = await google("PATCH", `/${event.id}`, { etag: event.etag, body: eventChanges(event, plan) });
      }
    } catch (err) {
      if ([409, 412].includes(err.status)) return open(res, ctx);
      console.error("lesson calendar save failed:", err);
      saveError = err;
    }

    if (saveError) {
      if (!allowEmailOnly) return showNotSaved(res, ctx, plan, saveError, extra);
      return approveWithoutCalendar(res, ctx, plan, saveError);
    }

    const warning = extra.saveLocation ? await rememberLocation(plan.location, extra.locationName) : "";
    return sendAndShow(res, ctx, event, warning);
  }

  async function approveWithoutCalendar(res, ctx, plan, saveError) {
    const { id, booking } = ctx;
    try {
      await sendLessonMail(booking, plan, false);
    } catch (err) {
      console.error("lesson email failed:", err);
      return sendNote(res, 500, "The email did not send.", `The lesson is not on your calendar either. Please try the Approve link again, or email ${booking.name} at ${booking.email}.`);
    }
    answeredBookings.set(id, "approved");
    emailedOnly.set(id, plan);
    const token = createBookingToken("approve", id, { ...booking, plan });
    const link = `${siteUrl()}/api/booking/approve?token=${token}`;
    const note = `${booking.name} was emailed about the lesson with ${booking.dogName}, but it is not on your calendar. Use this link to add it. Please use it instead of the one in the first booking email.`;
    await sendBookingMail({
      to: notifyEmail(),
      subject: `Add to calendar: lesson with ${booking.name} and ${booking.dogName}`,
      text: `${note}\n\nAdd to calendar: ${link}`,
      html: emailHtml(`${emailText(escHtml(note))}<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;"><tr>${emailButton("Add to calendar", link, true)}</tr></table>`)
    }).catch((err) => console.error("calendar retry link email failed:", err));
    return showEmailedOnly(res, token, booking, plan, { err: saveError });
  }

  async function addEvent(res, ctx, plan) {
    const { id, booking } = ctx;
    try {
      let event = await getEvent(eventId(id));
      if (isCancelled(event)) return showAlreadyCancelled(res);
      if (!event) {
        event = await google("POST", "", { body: newEvent(id, booking, plan, true) });
      } else if (emailStatus(id, event, eventPlan(event, booking)) === "never") {
        // An earlier save reached Google even though its reply did not reach us.
        event = await google("PATCH", `/${event.id}`, { etag: event.etag, body: eventChanges(event, plan) });
        event = await updateProps(event.id, { wfEmailed: fingerprint(plan) });
      }
      emailedOnly.delete(id);
      return showManage(res, ctx, event, { message: "The lesson is on your calendar. The client was not emailed again." });
    } catch (err) {
      if ([409, 412].includes(err.status)) return open(res, ctx);
      console.error("lesson calendar save failed:", err);
      return showEmailedOnly(res, ctx.token, booking, plan, { err, status: 502 });
    }
  }

  async function sendAndShow(res, ctx, event, warning = "") {
    const { id, booking } = ctx;
    answeredBookings.set(id, "approved");
    let sent;
    try {
      sent = await emailClient(id, booking, event);
    } catch (err) {
      console.error("lesson email not started:", err);
      sent = false;
    }
    const latest = await getEvent(eventId(id)).catch(() => event);
    return showManage(res, ctx, latest && !isCancelled(latest) ? latest : event, sent
      ? { message: "Done. The lesson is on your calendar.", warning }
      : { warning: `The lesson is on your calendar, but the email did not send. ${warning}`.trim() });
  }

  function showChangesNotSaved(res, ctx, plan, extra, err) {
    console.error("lesson change not saved:", err);
    return showReview(res, ctx, plan, { key: extra.seen, events: [] }, {
      ...extra, alert: `Your changes were not saved, and the client was not emailed. ${calendarProblem(err)} Please try again.`
    });
  }

  async function saveChanges(res, ctx, event, plan, extra, sendEmail) {
    const { id, booking } = ctx;
    const unchanged = fingerprint(eventPlan(event, booking)) === fingerprint(plan);
    if (!unchanged) {
      if (event.etag !== extra.etag) {
        return showManage(res, ctx, event, { warning: "This lesson changed since you opened it, so your edits were not saved. Please try again." });
      }
      const overlaps = await findOverlaps(id, plan);
      if (overlaps.key && overlaps.key !== extra.seen) {
        return showReview(res, ctx, plan, overlaps, { ...extra, alert: "Your calendar changed. Please check again before saving." });
      }
      try {
        event = await google("PATCH", `/${event.id}`, { etag: event.etag, body: eventChanges(event, plan) });
      } catch (err) {
        if (err.status === 412) return open(res, ctx);
        return showChangesNotSaved(res, ctx, plan, extra, err);
      }
    }
    const warning = extra.saveLocation ? await rememberLocation(plan.location, extra.locationName) : "";
    const status = emailStatus(id, event, plan);
    if (sendEmail && (status === "changed" || status === "never")) return sendAndShow(res, ctx, event, warning);
    return showManage(res, ctx, event, { message: "Your calendar is up to date.", warning });
  }

  // Shows wherever this booking has got to. Never changes or sends anything.
  async function open(res, ctx) {
    const { id, booking, expired } = ctx;
    let event;
    try {
      event = await getEvent(eventId(id));
    } catch (err) {
      if (expired) return showProblem(res, "Calendar not available", err, ctx);
      console.error("lesson lookup failed:", err);
    }
    if (isCancelled(event)) return showAlreadyCancelled(res);
    const plan = booking.plan || emailedOnly.get(id);
    if (event && !(plan && emailStatus(id, event, eventPlan(event, booking)) === "never")) return showManage(res, ctx, event);
    if (expired) return sendNote(res, 410, "This link did not work.", "This link has expired. Please email the client directly.");
    if (plan) return showEmailedOnly(res, createBookingToken("approve", id, { ...booking, plan }), booking, plan);
    return showForm(res, ctx, { date: booking.date, time: booking.time, minutes: DEFAULT_MINUTES, location: "", notes: "" });
  }

  async function runStep(res, ctx, body) {
    const { id, booking, expired } = ctx;
    const step = String(body.step || "");
    const plan = booking.plan || emailedOnly.get(id);
    if (step === "addEvent" && plan) return addEvent(res, ctx, plan);

    const extra = {
      etag: clean(body.etag, 100),
      seen: clean(body.seen, 64),
      saveLocation: body.saveLocation ? "1" : "",
      locationName: cleanLine(body.locationName, LOCATION_NAME_MAX)
    };
    const changing = Boolean(extra.etag);
    const starting = ["review", "edit", "confirm", "emailOnly"].includes(step) || body.remove;
    // An emailed or expired link can only work on a lesson that is already on the calendar.
    if (!changing && (!starting || plan || expired)) return open(res, ctx);

    let event;
    if (changing) {
      try {
        event = await getEvent(eventId(id));
      } catch (err) {
        const input = readPlan(body, booking, true);
        if (!["save", "saveAndEmail"].includes(step) || input.error) throw err;
        return showChangesNotSaved(res, ctx, input.plan, extra, err);
      }
      if (!event || isCancelled(event)) return open(res, ctx);
    }
    if (step === "change") return showForm(res, ctx, eventPlan(event, booking), { etag: event.etag });
    if (step === "askCancel") {
      const current = eventPlan(event, booking);
      const preview = cancelMailParts(booking, current);
      return page(res, "Cancel this lesson?", `
        ${details(planRows(booking, current))}
        <p>This removes the lesson from your calendar. Choose whether to email ${escHtml(booking.name)}:</p>
        <div class="lesson-note"><strong>Email wording if you send it:</strong><p class="lesson-small">Subject: ${escHtml(preview.subject)}</p>${preview.lines.map((line) => `<p>${escHtml(line)}</p>`).join("")}</div>
        ${form(ctx.token, `${field("etag", event.etag)}<div class="lesson-actions">${button("cancelAndEmail", "Cancel and email client")}${button("cancel", "Cancel without emailing", true)}${button("open", "Keep lesson", true)}</div>`)}`);
    }
    if (step === "cancel" || step === "cancelAndEmail") {
      const current = eventPlan(event, booking);
      await google("DELETE", `/${event.id}`).catch((err) => {
        if (![404, 410].includes(err.status)) throw err;
      });
      if (step === "cancelAndEmail") {
        try {
          await sendCancelMail(booking, current);
          return sendNote(res, 200, "Lesson canceled.", `The lesson is off your calendar and we emailed ${booking.name} at ${booking.email}.`);
        } catch (err) {
          console.error("lesson cancel email failed:", err);
          return sendNote(res, 200, "Lesson canceled.", `The lesson is off your calendar, but the email to ${booking.name} did not send. Please let them know at ${booking.email}.`);
        }
      }
      return showCancelled(res, booking);
    }
    if (step === "markSent") {
      const current = fingerprint(eventPlan(event, booking));
      return showManage(res, ctx, await updateProps(event.id, { wfEmailed: current, wfSending: "" }));
    }
    if (step === "email") {
      // A repeat tap arrives with the etag from before the first email, so it stops here.
      if (event.etag !== extra.etag) return showManage(res, ctx, event);
      return sendAndShow(res, ctx, event);
    }

    const input = readPlan(body, booking, changing);
    if (body.remove) {
      let result = { message: "Saved location removed." };
      try {
        await changeLocations((entries) => entries.filter((entry) => entry.key !== body.remove));
      } catch (err) {
        console.error("saved location could not be removed:", err);
        result = { error: "The saved location could not be removed. Please try again." };
      }
      return showForm(res, ctx, input.plan, { ...extra, ...result });
    }
    if (step === "edit") return showForm(res, ctx, input.plan, extra);
    if (!["review", "confirm", "emailOnly", "save", "saveAndEmail"].includes(step)) return open(res, ctx);
    if (input.error) return showForm(res, ctx, input.plan, { ...extra, error: input.error });
    if (step === "review") return showReview(res, ctx, input.plan, await findOverlaps(id, input.plan), extra);
    if (changing) return saveChanges(res, ctx, event, input.plan, extra, step === "saveAndEmail");
    return approve(res, ctx, input.plan, extra, step === "emailOnly");
  }

  function context(result, token) {
    const data = result.data || result.expired;
    const { private: sealed, ...booking } = data.booking;
    return {
      id: data.id,
      token,
      expired: Boolean(result.expired),
      booking: { message: "", phone: "", ...booking, ...(sealed ? decryptPrivate(sealed) : {}) }
    };
  }

  // Returns true when the link belongs to a lesson and has been answered here.
  async function handle(res, token, body) {
    const result = readBookingToken(token, "approve");
    const data = result.data || result.expired;
    if (!data || data.booking.service !== "Lesson") return false;
    const ctx = context(result, token);
    try {
      await inTurn(ctx.id, () => {
        if (answeredBookings.get(ctx.id) === "declined") {
          return sendNote(res, 200, "Already declined.", `This request was already declined, so no new email was sent. To change your answer, email ${ctx.booking.name} at ${ctx.booking.email}.`);
        }
        return body ? runStep(res, ctx, body) : open(res, ctx);
      });
    } catch (err) {
      console.error("lesson step failed:", err);
      if (!res.headersSent) showProblem(res, "That did not go through", err, ctx);
    }
    return true;
  }

  // Declining must not email a client whose lesson is already on the calendar.
  async function isOnCalendar(id) {
    try {
      const event = await getEvent(eventId(id));
      return Boolean(event) && !isCancelled(event);
    } catch (err) {
      console.error("lesson lookup failed:", err);
      return false;
    }
  }

  return { handle, isOnCalendar, inTurn };
};
