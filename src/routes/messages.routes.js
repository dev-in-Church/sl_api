// Emails from the manager to suppliers (price changes, announcements, ...).
// Mount behind the same auth as the other admin routes:
//   app.use("/api/messages", messagesRoutes);
import { Router } from "express";
import { pool } from "../config/db.js";
import { requireAuth, requireRoles } from "../middleware/auth.js";
import { emailConfigured, sendBulkEmails } from "../services/email.service.js";
import { buildMessageEmail } from "../services/message-email.service.js";

const router = Router();
router.use(requireAuth, requireRoles("manager", "admin"));

const MAX_RECIPIENTS = 1000;
const isUuid = (value) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value));

function readContent(body) {
  const subject = String(body.subject ?? "").trim();
  const text = String(body.body ?? "").trim();
  if (subject.length < 3 || subject.length > 150)
    return { error: "Enter a subject between 3 and 150 characters." };
  if (!text) return { error: "Write a message." };
  if (text.length > 10000) return { error: "The message is too long (10,000 characters at most)." };
  return { subject, text, greeting: body.greeting !== false };
}

const notConfigured = (res) =>
  res.status(503).json({
    error: "Email is not set up on the server (RESEND_API_KEY is missing), so nothing was sent.",
  });

// ---------------------------------------------------------------------------
// POST /messages/test   { subject, body, greeting }
// Sends one copy to the logged-in manager, so they can see what suppliers will get.
router.post("/test", async (req, res, next) => {
  try {
    if (!emailConfigured()) return notConfigured(res);
    const content = readContent(req.body);
    if (content.error) return res.status(400).json({ error: content.error });
    const to = req.user.email;
    if (!to) return res.status(400).json({ error: "Your account has no email address." });

    const built = buildMessageEmail({
      subject: content.subject,
      body: content.text,
      name: "Supplier Name",
      greeting: content.greeting,
    });
    const [result] = await sendBulkEmails([{ to, ...built, subject: `[Test] ${built.subject}` }]);
    if (!result.sent) return res.status(502).json({ error: result.reason || "The test email could not be sent." });
    res.json({ data: { sent: true, to } });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// POST /messages   { subject, body, greeting, supplierIds: [...] }
// Sends the message to each chosen supplier, as a separate email to each, and logs the result.
router.post("/", async (req, res, next) => {
  try {
    if (!emailConfigured()) return notConfigured(res);
    const content = readContent(req.body);
    if (content.error) return res.status(400).json({ error: content.error });

    const ids = Array.isArray(req.body.supplierIds)
      ? [...new Set(req.body.supplierIds.map(String))]
      : [];
    if (!ids.length) return res.status(400).json({ error: "Choose at least one supplier." });
    if (ids.length > MAX_RECIPIENTS)
      return res.status(400).json({ error: `You can send to at most ${MAX_RECIPIENTS} suppliers at once.` });
    if (!ids.every(isUuid)) return res.status(400).json({ error: "One of the suppliers is not valid." });

    const found = await pool.query(
      `SELECT sp.id, sp.full_name, u.email
         FROM supplier_profiles sp
         JOIN users u ON u.id = sp.user_id
        WHERE sp.id = ANY($1::uuid[])
        ORDER BY sp.full_name`,
      [ids],
    );
    if (!found.rowCount) return res.status(404).json({ error: "No matching suppliers were found." });
    const recipients = found.rows;

    const results = await sendBulkEmails(
      recipients.map((r) =>
        ({
          to: r.email,
          ...buildMessageEmail({
            subject: content.subject,
            body: content.text,
            name: r.full_name,
            greeting: content.greeting,
          }),
        }),
      ),
    );
    const sent = results.filter((r) => r.sent).length;
    const failed = results.length - sent;

    // Keep a record. If this fails the emails have still gone out, so don't report an error.
    let messageId = null;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const message = await client.query(
        `INSERT INTO supplier_messages (subject, body, greeting, sent_by, recipient_count, sent_count, failed_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [content.subject, content.text, content.greeting, req.user.id, results.length, sent, failed],
      );
      messageId = message.rows[0].id;
      await client.query(
        `INSERT INTO supplier_message_recipients (message_id, supplier_profile_id, full_name, email, status, error)
         SELECT $1, * FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[])`,
        [
          messageId,
          recipients.map((r) => r.id),
          recipients.map((r) => r.full_name),
          recipients.map((r) => r.email),
          results.map((r) => (r.sent ? "sent" : "failed")),
          results.map((r) => (r.sent ? null : String(r.reason ?? "Send failed").slice(0, 500))),
        ],
      );
      await client.query("COMMIT");
    } catch (logError) {
      await client.query("ROLLBACK").catch(() => {});
      messageId = null;
      console.error("[messages] could not log the message:", logError);
    } finally {
      client.release();
    }

    res.status(201).json({
      data: {
        id: messageId,
        total: results.length,
        sent,
        failed,
        failures: recipients
          .map((r, i) => ({ supplierId: r.id, name: r.full_name, email: r.email, reason: results[i].reason }))
          .filter((_, i) => !results[i].sent),
      },
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// GET /messages?page=1&pageSize=20   what has been sent so far
router.get("/", async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
    const [count, list] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS total FROM supplier_messages"),
      pool.query(
        `SELECT m.id, m.subject, m.recipient_count, m.sent_count, m.failed_count, m.created_at,
                u.email AS sent_by
           FROM supplier_messages m
           LEFT JOIN users u ON u.id = m.sent_by
          ORDER BY m.created_at DESC
          LIMIT $1 OFFSET $2`,
        [pageSize, (page - 1) * pageSize],
      ),
    ]);
    const total = count.rows[0].total;
    res.json({
      data: list.rows,
      meta: { total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    });
  } catch (error) {
    next(error);
  }
});

// GET /messages/:id   one message with who it went to
router.get("/:id", async (req, res, next) => {
  try {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Message not found" });
    const message = await pool.query(
      `SELECT m.id, m.subject, m.body, m.greeting, m.recipient_count, m.sent_count, m.failed_count,
              m.created_at, u.email AS sent_by
         FROM supplier_messages m
         LEFT JOIN users u ON u.id = m.sent_by
        WHERE m.id = $1`,
      [req.params.id],
    );
    if (!message.rowCount) return res.status(404).json({ error: "Message not found" });
    const recipients = await pool.query(
      `SELECT supplier_profile_id, full_name, email, status, error
         FROM supplier_message_recipients
        WHERE message_id = $1
        ORDER BY (status = 'failed') DESC, full_name`,
      [req.params.id],
    );
    res.json({ data: { ...message.rows[0], recipients: recipients.rows } });
  } catch (error) {
    next(error);
  }
});

export default router;
