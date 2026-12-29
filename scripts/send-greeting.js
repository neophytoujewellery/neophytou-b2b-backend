import 'dotenv/config';
import pool from '../src/db/pool.js';
import env from '../src/config/env.js';
import { sendEmail } from '../src/lib/brevo.js';
import { unsubUrl } from '../src/lib/unsubscribe.js';
import { getSetting } from '../src/lib/settings.js';

// Sends the greeting written on the dashboard's Greeting page.
//   (no flag)      dry-run: lists who would get it
//   --test         one sample to --to=<address>, or to TEST_EMAILS
//   --live --yes   real recipients; each address gets one email per occasion
// Options: --audience=selected|partners|contacted|all   <number> = batch size
//          --audience=typed --job=<id>   only the addresses saved with that job

// Keep in sync with frontend/lib/greeting.ts
const AUDIENCES = {
  selected: `send_selected = true AND email_valid = 'valid'`,
  partners: `application_status = 'approved' AND email_valid IS DISTINCT FROM 'invalid'`,
  contacted: `emails_sent > 0 AND email_valid = 'valid'`,
  all: `(email_valid = 'valid' OR (application_status = 'approved' AND email_valid IS DISTINCT FROM 'invalid'))`,
};

const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) || '';
const mode = args.includes('--live') ? 'live' : args.includes('--test') ? 'test' : 'dry';
const limit = parseInt(args.find((a) => /^\d+$/.test(a)) || '0', 10);

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function buildEmail(body, unsub, senderName) {
  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.7;color:#222;max-width:560px">` +
    `${esc(body).replace(/\r?\n/g, '<br>')}` +
    `<div style="margin-top:28px;padding-top:14px;border-top:1px solid #e5e5e5;font-size:12px;color:#777;text-align:center">` +
    `${esc(senderName)}<br>Don't want to receive these emails? ` +
    `<a href="${unsub}" style="color:#555;font-weight:bold;text-decoration:underline">Unsubscribe</a></div></div>`;
  return { html, text: `${body}\n\n—\n${senderName}\nUnsubscribe: ${unsub}` };
}

async function run() {
  const audience = opt('audience') || 'selected';
  const { rows: job } = audience === 'typed'
    ? await pool.query(`SELECT params->'emails' AS emails FROM jobs WHERE id = $1`, [Number(opt('job')) || 0])
    : { rows: [] };
  const typed = [...new Set((Array.isArray(job[0]?.emails) ? job[0].emails : []).map(String).map((s) => s.trim().toLowerCase()).filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)))];
  if (audience === 'typed' && !typed.length) throw new Error('no email address given');
  if (audience !== 'typed' && !AUDIENCES[audience]) throw new Error(`unknown audience: ${audience}`);
  if (mode === 'live' && !args.includes('--yes')) throw new Error('live mode needs --yes');

  const senderEmail = env.SENDER_EMAIL;
  const senderName = env.SENDER_NAME || 'Neophytou Jewellery';
  if (mode !== 'dry' && !senderEmail) throw new Error('SENDER_EMAIL is not set');

  const occasion = (await getSetting('greeting_name')).trim();
  const subject = (await getSetting('greeting_subject')).trim();
  const body = (await getSetting('greeting_body')).trim();
  if (!occasion || !subject || !body) throw new Error('occasion, subject and message are all required');

  const deliver = (to, subj) => {
    const unsub = unsubUrl(to);
    return sendEmail({
      to, subject: subj, ...buildEmail(body, unsub, senderName), senderEmail, senderName,
      headers: { 'List-Unsubscribe': `<${unsub}>` }, tags: [`mode:${mode}`, 'greeting'],
    });
  };

  if (mode === 'test') {
    const list = (opt('to') || env.TEST_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!list.length) throw new Error('no test address given');
    console.log('Copy for you. No shop receives this.\n');
    for (const to of list) {
      await deliver(to, `[Copy] ${subject}`);
      console.log(`Sent a copy to ${to}`);
    }
    return;
  }

  await pool.query(`CREATE TABLE IF NOT EXISTS greeting_log (
    greeting TEXT NOT NULL, email TEXT NOT NULL, sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (greeting, email))`);

  const source = audience === 'typed'
    ? `SELECT t.email, 'typed address' AS business_name, 0 AS fit_score, t.id FROM unnest($2::text[]) WITH ORDINALITY AS t(email, id)`
    : `SELECT DISTINCT ON (lower(trim(email))) lower(trim(email)) AS email, business_name, fit_score, id
       FROM leads WHERE ${AUDIENCES[audience]} AND email IS NOT NULL
       ORDER BY lower(trim(email)), fit_score DESC NULLS LAST`;

  const { rows } = await pool.query(
    `SELECT * FROM (
       ${source}) x
     WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE lower(trim(l.email)) = x.email
                       AND (l.do_not_contact = true OR l.unsubscribed = true OR l.bounced = true))
       AND NOT EXISTS (SELECT 1 FROM suppression s WHERE lower(s.email) = x.email)
       AND NOT EXISTS (SELECT 1 FROM greeting_log g WHERE g.greeting = $1 AND g.email = x.email)
     ORDER BY fit_score DESC NULLS LAST, id ${limit > 0 ? `LIMIT ${limit}` : ''}`,
    audience === 'typed' ? [occasion, typed] : [occasion]
  );

  console.log(mode === 'live' ? `LIVE — ${occasion}\n` : `DRY-RUN — nothing is sent (${occasion})\n`);
  let sent = 0, failed = 0;
  for (const r of rows) {
    if (mode === 'dry') { console.log(`Would send to ${r.email} (${r.business_name})`); continue; }
    // Claim the address first, so an interrupted run can never greet it twice.
    const claim = await pool.query(
      `INSERT INTO greeting_log (greeting, email) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [occasion, r.email]);
    if (!claim.rowCount) continue;
    try {
      await deliver(r.email, subject);
      sent++;
      console.log(`Sent to ${r.email} (${r.business_name})`);
    } catch (err) {
      failed++;
      await pool.query(`DELETE FROM greeting_log WHERE greeting = $1 AND email = $2`, [occasion, r.email]);
      console.log(`FAILED ${r.email}: ${err.message}`);
    }
  }
  console.log(mode === 'dry' ? `\nTotal: ${rows.length}` : `\nSent: ${sent}   Failed: ${failed}`);
  if (failed) process.exitCode = 1;
}

run()
  .catch((err) => { console.error('Error:', err.message); process.exitCode = 1; })
  .finally(() => pool.end());
