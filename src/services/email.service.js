// Sends email through Resend (already used for the report emails).
// Needs RESEND_API_KEY, and a sender on a domain verified in Resend.
//
// Optional settings:
//   RESEND_FROM_EMAIL          sender for receipts and notices
//   RESEND_ANNOUNCEMENTS_FROM  sender for messages typed in the manager app (falls back to the one above)
//   RESEND_REPLY_TO            where suppliers' replies to those messages go, e.g. info@yourdomain
//
// None of these functions throw: callers get { sent, reason } and decide what to tell the user.
import { randomUUID } from "node:crypto";
import { Resend } from "resend";

let client;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function sendEmail({ to, subject, html }) {
  if (!process.env.RESEND_API_KEY) {
    console.warn(
      "[email] RESEND_API_KEY is not set, so the email was skipped.",
    );
    return {
      sent: false,
      reason: "Email is not configured (RESEND_API_KEY is missing).",
    };
  }
  try {
    client ??= new Resend(process.env.RESEND_API_KEY);
    const { error } = await client.emails.send({
      from:
        process.env.RESEND_FROM_EMAIL ||
        "SuperLeo Payments <payments@dairy.superleo.co.ke>",
      to: [to],
      subject,
      html,
    });
    if (error) {
      console.error("[email] send failed:", error.message);
      return { sent: false, reason: error.message };
    }
    return { sent: true };
  } catch (error) {
    console.error("[email] send failed:", error);
    return { sent: false, reason: error.message || "Email could not be sent." };
  }
}

export const emailConfigured = () => Boolean(process.env.RESEND_API_KEY);

// Sends many separate emails (each recipient only ever sees their own address).
// messages: [{ to, subject, html, text }]  ->  results in the same order: [{ sent, reason? }]
//
// Resend takes up to 100 emails per batch call and limits requests per second, so larger sends
// go out in batches with a short pause, and small sends go one at a time.
//
// Every request carries an idempotency key. That matters: if the connection drops AFTER Resend
// accepted a request, the reply is lost and we can't tell whether it was sent. Retrying with the
// SAME key is safe, because Resend then returns the original result instead of sending again.
// A request is only repeated as separate emails when Resend clearly REFUSED the whole batch.
const UNCONFIRMED =
  "Could not confirm delivery because the connection to the email service failed. Check the Resend logs before sending again.";

// No HTTP status at all (network trouble), rate limited, or a Resend server error
const isTransient = (error) =>
  !error.statusCode || error.statusCode === 429 || error.statusCode >= 500;

async function attempt(call, tries = 3) {
  let result;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await wait(1500 * i);
    try {
      result = await call();
    } catch (err) {
      result = {
        data: null,
        error: { statusCode: null, message: err.message },
      };
    }
    if (!result.error || !isTransient(result.error)) return result;
  }
  return result;
}

function failureReason(error) {
  if (error.statusCode === 429)
    return "The email service is busy (rate limited). Try again in a moment.";
  return isTransient(error) ? UNCONFIRMED : error.message;
}

export async function sendBulkEmails(messages) {
  if (!emailConfigured()) {
    return messages.map(() => ({
      sent: false,
      reason: "Email is not configured (RESEND_API_KEY is missing).",
    }));
  }
  client ??= new Resend(process.env.RESEND_API_KEY);
  const from =
    process.env.RESEND_ANNOUNCEMENTS_FROM ||
    process.env.RESEND_FROM_EMAIL ||
    "SuperLeo <info@dairy.superleo.co.ke>";
  const replyTo = process.env.RESEND_REPLY_TO || undefined;
  const runId = randomUUID();
  const results = new Array(messages.length);

  const payloads = messages.map((m) => ({
    from,
    to: [m.to],
    subject: m.subject,
    html: m.html,
    text: m.text,
    ...(replyTo ? { replyTo } : {}),
  }));

  async function sendOne(index) {
    const result = await attempt(() =>
      client.emails.send(payloads[index], {
        idempotencyKey: `${runId}-one-${index}`,
      }),
    );
    results[index] = result.error
      ? { sent: false, reason: failureReason(result.error) }
      : { sent: true };
  }

  // Small sends (the usual case: one supplier, or a few): one at a time
  if (messages.length <= 5) {
    for (let i = 0; i < messages.length; i++) {
      if (i > 0) await wait(600);
      await sendOne(i);
    }
    return results;
  }

  for (let start = 0; start < messages.length; start += 100) {
    const end = Math.min(start + 100, messages.length);
    const result = await attempt(() =>
      client.batch.send(payloads.slice(start, end), {
        idempotencyKey: `${runId}-batch-${start}`,
      }),
    );

    if (!result.error) {
      for (let i = start; i < end; i++) results[i] = { sent: true };
    } else if (isTransient(result.error)) {
      // Could not tell whether Resend got it. Do NOT re-send as separate emails: that could duplicate.
      for (let i = start; i < end; i++)
        results[i] = { sent: false, reason: failureReason(result.error) };
    } else {
      // Resend refused the whole batch (for example one invalid address), so nothing was sent.
      // Send them one by one, so only the bad address fails.
      for (let i = start; i < end; i++) {
        await wait(600);
        await sendOne(i);
      }
    }
    if (end < messages.length) await wait(600);
  }
  return results;
}
