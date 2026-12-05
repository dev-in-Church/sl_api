// Turns the plain text a manager types into a branded email (HTML + plain-text versions).
//   {name} in the subject or message is replaced by the supplier's name.
//   Blank lines start a new paragraph; web addresses become links.
const LOGO_URL =
  process.env.EMAIL_LOGO_URL ||
  "https://hebbkx1anhila5yf.public.blob.vercel-storage.com/superleo-Qcna9ovPl4HLITmsrTIfNSJelc9ykc.png";

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

function linkify(escaped) {
  return escaped.replace(/https?:\/\/[^\s<]+/g, (url) => {
    const trailing = url.match(/[.,;:!?)]+$/)?.[0] ?? "";
    const clean = trailing ? url.slice(0, -trailing.length) : url;
    return `<a href="${clean}" style="color:#0a6b48">${clean}</a>${trailing}`;
  });
}

export function buildMessageEmail({ subject, body, name, greeting = true }) {
  const personalize = (value) => String(value).replaceAll("{name}", name);
  const finalSubject = personalize(subject).trim();
  const text = personalize(body).replace(/\r\n/g, "\n").trim();

  const paragraphs = text
    .split(/\n{2,}/)
    .map(
      (p) =>
        `<p style="margin:0 0 14px;font-size:15px;line-height:24px;color:#17372d">${linkify(esc(p)).replace(/\n/g, "<br>")}</p>`,
    )
    .join("");

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f7f2;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f7f2;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #dce6dd;border-radius:16px">
<tr><td style="padding:24px 28px 8px"><img src="${esc(LOGO_URL)}" alt="SuperLeo" height="34" style="display:block;height:34px;width:auto"></td></tr>
<tr><td style="padding:8px 28px 0"><h1 style="margin:0 0 16px;font-size:20px;color:#17372d">${esc(finalSubject)}</h1>
${greeting ? `<p style="margin:0 0 14px;font-size:15px;line-height:24px;color:#17372d">Hello ${esc(name)},</p>` : ""}
${paragraphs}</td></tr>
<tr><td style="padding:8px 28px 26px"><p style="margin:0;font-size:13px;line-height:20px;color:#71847a">SuperLeo Dairy Management</p></td></tr>
</table></td></tr></table></body></html>`;

  const plain = `${greeting ? `Hello ${name},\n\n` : ""}${text}\n\n— SuperLeo Dairy Management`;
  return { subject: finalSubject, html, text: plain };
}
