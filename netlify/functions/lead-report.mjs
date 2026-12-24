import { getStore } from '@netlify/blobs';
import { sendEmail, escapeHtml, ENQUIRY_RECIPIENT, LEADS_STORE } from './_shared.mjs';

// Daily at 03:30 UTC = 9:00 AM IST. Use "Run now" in the Netlify UI to trigger manually.
export const config = { schedule: '30 3 * * *' };

const KEEP_REPORTED_MS = 14 * 24 * 60 * 60 * 1000; // forget reported leads after 14 days
const STILL_IN_PROGRESS_MS = 20 * 60 * 1000;       // skip people who may still be mid-form

const fmtIST = ts => new Date(ts).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true
});

async function otpDelivery(emailId) {
  if (!emailId) return null;
  try {
    const res = await fetch(`https://api.resend.com/emails/${emailId}`, {
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }
    });
    if (!res.ok) return null;
    return (await res.json()).last_event || null;
  } catch {
    return null;
  }
}

function statusNote(lead, delivery) {
  if (lead.notifyFailed) return { text: 'Verified — but your notification email failed. Treat as a full enquiry.', color: '#b91c1c' };
  if (lead.sendFailed) return { text: 'Code could not be sent (sending error or daily quota reached).', color: '#b91c1c' };
  if (delivery === 'bounced' || delivery === 'suppressed') return { text: 'Code bounced — email address is likely wrong. Call or WhatsApp them.', color: '#b91c1c' };
  if (['delivered', 'opened', 'clicked'].includes(delivery)) return { text: 'Code delivered, never completed — may have landed in Spam.', color: '#b45309' };
  return { text: delivery ? `Code status: ${delivery}` : 'Code delivery status unknown.', color: '#b45309' };
}

function whatsappLink(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) digits = '91' + digits;
  return digits.length >= 11 ? `https://wa.me/${digits}` : null;
}

export default async () => {
  const leads = getStore(LEADS_STORE);
  const { blobs } = await leads.list();
  const now = Date.now();
  const pending = [];

  for (const { key } of blobs) {
    const lead = await leads.get(key, { type: 'json' });
    if (!lead) continue;
    if (lead.reportedAt) {
      if (now - lead.reportedAt > KEEP_REPORTED_MS) await leads.delete(key);
      continue;
    }
    if (!lead.notifyFailed && now - (lead.lastRequestedAt || 0) < STILL_IN_PROGRESS_MS) continue;
    pending.push(lead);
  }

  if (!pending.length) return new Response('No incomplete leads to report.');

  pending.sort((a, b) => (b.lastRequestedAt || 0) - (a.lastRequestedAt || 0));
  const rows = [];
  for (const lead of pending) {
    const delivery = lead.notifyFailed ? null : await otpDelivery(lead.lastOtpEmailId);
    rows.push({ lead, note: statusNote(lead, delivery) });
  }

  const n = rows.length;
  const cell = 'padding:10px 8px;border-bottom:1px solid #e4ede7;vertical-align:top;font-size:0.88rem;';
  const htmlRows = rows.map(({ lead, note }) => {
    const wa = whatsappLink(lead.phone);
    const phoneHtml = lead.phone
      ? `${escapeHtml(lead.phone)}${wa ? ` · <a href="${wa}" style="color:#107c41;">WhatsApp</a>` : ''}`
      : '<span style="color:#8b9a91;">no phone</span>';
    return `
      <tr>
        <td style="${cell}"><strong>${escapeHtml(lead.name) || '<span style="color:#8b9a91;">(no name)</span>'}</strong><br>
          <a href="mailto:${escapeHtml(lead.email)}" style="color:#107c41;">${escapeHtml(lead.email)}</a><br>${phoneHtml}</td>
        <td style="${cell}">${escapeHtml(lead.requestFor) || '—'}</td>
        <td style="${cell}">${escapeHtml(lead.message) || '—'}</td>
        <td style="${cell}white-space:nowrap;">${fmtIST(lead.lastRequestedAt)}<br>
          <span style="color:#8b9a91;">${lead.codesRequested || 1} code${(lead.codesRequested || 1) > 1 ? 's' : ''} requested</span></td>
        <td style="${cell}color:${note.color};font-weight:600;">${escapeHtml(note.text)}</td>
      </tr>`;
  }).join('');

  const text = rows.map(({ lead, note }, i) =>
    `${i + 1}. ${lead.name || '(no name)'} — ${lead.email} — ${lead.phone || 'no phone'}\n` +
    `   Looking for: ${lead.requestFor || '—'} | Last tried: ${fmtIST(lead.lastRequestedAt)} | Codes: ${lead.codesRequested || 1}\n` +
    `   Status: ${note.text}\n   Message: ${lead.message || '—'}`
  ).join('\n\n');

  try {
    await sendEmail({
      to: ENQUIRY_RECIPIENT,
      subject: `${n} incomplete enquir${n === 1 ? 'y' : 'ies'} to follow up — RecoGST`,
      text: `These visitors started the contact form but didn't complete it.\n\n${text}`,
      html: `
        <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:760px;margin:0 auto;">
          <h2 style="color:#143a2b;margin:0 0 6px;">${n} incomplete enquir${n === 1 ? 'y' : 'ies'} to follow up</h2>
          <p style="color:#5b6b7d;font-size:0.92rem;margin:0 0 18px;">These visitors started the contact form but never completed email verification. Newest first.</p>
          <table style="width:100%;border-collapse:collapse;">
            <thead><tr style="text-align:left;color:#5b6b7d;font-size:0.75rem;text-transform:uppercase;letter-spacing:0.5px;">
              <th style="padding:8px;">Visitor</th><th style="padding:8px;">Looking for</th><th style="padding:8px;">Message</th>
              <th style="padding:8px;">Last tried (IST)</th><th style="padding:8px;">Status</th>
            </tr></thead>
            <tbody>${htmlRows}</tbody>
          </table>
        </div>`
    });
  } catch (err) {
    // Leave them unreported so they're included in the next run.
    console.error('lead report sendEmail failed', err);
    return new Response('Report email failed; will retry next run.', { status: 500 });
  }

  for (const { lead } of rows) {
    await leads.setJSON(lead.email, { ...lead, reportedAt: now });
  }
  return new Response(`Reported ${n} incomplete lead(s).`);
};
