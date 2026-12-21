// WeBuildWhat — /api/intake
// Receives the 5-step /start Typeform answers (+ optional spreadsheet) and emails the lead
// to Jackson via Resend. Optionally mirrors the lead to a Google Sheet webhook.
// Zero dependencies: CommonJS Vercel Node.js serverless function using global fetch.

'use strict';

const MAX_FILE_BYTES = 3 * 1024 * 1024; // 3 MB decoded (stays under Vercel 4.5 MB body limit after base64)
const ALLOWED_EXT = /\.(xlsx|xls|csv)$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TEXT = 5000;
const SHEET_TIMEOUT_MS = 5000;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeFilename(name) {
  const base = String(name || 'spreadsheet').split(/[\\/]/).pop();
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
  return (cleaned || 'spreadsheet').slice(0, 150);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body !== undefined && req.body !== null) {
      if (Buffer.isBuffer(req.body)) {
        try { return resolve(JSON.parse(req.body.toString('utf8') || '{}')); } catch (e) { return reject(e); }
      }
      if (typeof req.body === 'string') {
        try { return resolve(JSON.parse(req.body || '{}')); } catch (e) { return reject(e); }
      }
      if (typeof req.body === 'object') return resolve(req.body);
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 4.4 * 1024 * 1024) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function decodeBase64(b64) {
  const clean = String(b64).replace(/^data:[^;,]*,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) return null;
  return Buffer.from(clean, 'base64');
}

function timestamps(d) {
  const utc = d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  const myt = new Date(d.getTime() + 8 * 3600 * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' MYT (UTC+8)');
  return { iso: d.toISOString(), utc, myt };
}

module.exports = async (req, res) => {
  const method = String(req.method || '').toUpperCase();

  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'POST, OPTIONS');
    res.end();
    return;
  }
  if (method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return send(res, 405, { error: 'Method not allowed' });
  }

  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    if (e && e.message === 'too_large') return send(res, 413, { error: 'Your submission is too large. Please use a spreadsheet under 3 MB.' });
    return send(res, 400, { error: 'Invalid request body.' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return send(res, 400, { error: 'Invalid request body.' });
  }

  const softwareWish = str(body.softwareWish);
  const problemToSolve = str(body.problemToSolve);
  const whoIsItFor = str(body.whoIsItFor);
  const sheetUrl = str(body.sheetUrl);
  const name = str(body.name);
  const email = str(body.email);
  const phone = str(body.phone);

  const missing = [];
  if (!softwareWish) missing.push('softwareWish');
  if (!problemToSolve) missing.push('problemToSolve');
  if (!whoIsItFor) missing.push('whoIsItFor');
  if (!name) missing.push('name');
  if (!email) missing.push('email');
  if (missing.length) {
    return send(res, 400, { error: 'Please fill in all required questions.', missing });
  }
  if (!EMAIL_RE.test(email) || email.length > 254) {
    return send(res, 400, { error: 'Please enter a valid email address.' });
  }
  for (const v of [softwareWish, problemToSolve, whoIsItFor, sheetUrl, name, phone]) {
    if (v.length > MAX_TEXT) return send(res, 400, { error: 'One of your answers is too long. Please shorten it and try again.' });
  }

  // Optional file
  let file = null;
  if (body.file !== undefined && body.file !== null && body.file !== '') {
    const f = body.file;
    if (typeof f !== 'object' || Array.isArray(f)) {
      return send(res, 400, { error: 'Invalid file upload.' });
    }
    const filename = safeFilename(f.filename);
    if (!ALLOWED_EXT.test(filename)) {
      return send(res, 400, { error: 'Please upload an .xlsx, .xls or .csv file.' });
    }
    if (typeof f.base64 !== 'string' || !f.base64) {
      return send(res, 400, { error: 'Invalid file upload.' });
    }
    const buf = decodeBase64(f.base64);
    if (!buf || buf.length === 0) {
      return send(res, 400, { error: 'The uploaded file could not be read. Please try uploading it again.' });
    }
    if (buf.length > MAX_FILE_BYTES) {
      return send(res, 400, { error: 'That file is over 3 MB. Please upload a smaller spreadsheet or paste a Google Sheet link.' });
    }
    file = { filename, mimeType: str(f.mimeType), base64: buf.toString('base64'), size: buf.length };
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('[intake] RESEND_API_KEY is not set');
    return send(res, 503, { error: 'Lead intake email is not configured yet. Please try again shortly.' });
  }

  const ts = timestamps(new Date());
  const sheetSample = file ? 'File: ' + file.filename : sheetUrl ? 'Link: ' + sheetUrl : 'Skipped';

  const rows = [
    ['Received (UTC)', ts.utc],
    ['Received (MYT)', ts.myt],
    ['Name', name],
    ['Email', email],
    ['WhatsApp / phone', phone || '—'],
    ['1. Software they wish they had', softwareWish],
    ['2. Problem to solve', problemToSolve],
    ['3. Who it is for', whoIsItFor],
    ['4. Spreadsheet sample', sheetSample],
  ];
  if (file && sheetUrl) rows.push(['   Google Sheet link', sheetUrl]);
  if (file) rows.push(['   File size', (file.size / 1024).toFixed(1) + ' KB']);

  const html =
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#111;line-height:1.5">' +
    '<h2 style="margin:0 0 12px">New WeBuildWhat preview request</h2>' +
    '<table cellpadding="6" cellspacing="0" style="border-collapse:collapse">' +
    rows.map(([k, v]) =>
      '<tr><td style="vertical-align:top;color:#555;white-space:nowrap;border-bottom:1px solid #eee"><b>' + escapeHtml(k) +
      '</b></td><td style="vertical-align:top;border-bottom:1px solid #eee;white-space:pre-wrap">' + escapeHtml(v) + '</td></tr>'
    ).join('') +
    '</table>' +
    '<p style="color:#777;margin-top:14px">Reply to this email to answer ' + escapeHtml(name) + ' directly.</p>' +
    '</div>';

  const text = 'New WeBuildWhat preview request\n\n' + rows.map(([k, v]) => k.trim() + ': ' + v).join('\n') + '\n';

  const payload = {
    from: process.env.RESEND_FROM_EMAIL || 'WeBuildWhat <onboarding@resend.dev>',
    to: [process.env.LEAD_NOTIFY_EMAIL || 'jacksonfoo.ads@gmail.com'],
    reply_to: email,
    subject: 'New WeBuildWhat Preview Request — ' + name.replace(/[\r\n]+/g, ' ').slice(0, 120),
    html,
    text,
  };
  if (file) payload.attachments = [{ filename: file.filename, content: file.base64 }];

  let resendRes;
  try {
    resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    console.error('[intake] Resend request failed:', e && e.message);
    return send(res, 502, { error: 'Could not deliver your request right now. Please try again.' });
  }
  if (!resendRes.ok) {
    let detail = '';
    try { detail = (await resendRes.text()).slice(0, 500); } catch (_) {}
    console.error('[intake] Resend error', resendRes.status, detail);
    return send(res, 502, { error: 'Could not deliver your request right now. Please try again.' });
  }

  // Optional Google Sheet logging — never fails the lead.
  const hook = process.env.SHEET_WEBHOOK_URL;
  if (hook) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SHEET_TIMEOUT_MS);
    try {
      const r = await fetch(hook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timestamp: ts.iso,
          softwareWish,
          problemToSolve,
          whoIsItFor,
          sheetUrl,
          filename: file ? file.filename : '',
          name,
          email,
          phone,
        }),
        signal: ctrl.signal,
        redirect: 'follow',
      });
      if (!r.ok) console.warn('[intake] Sheet webhook returned', r.status);
    } catch (e) {
      console.warn('[intake] Sheet webhook failed:', e && (e.name === 'AbortError' ? 'timeout' : e.message));
    } finally {
      clearTimeout(timer);
    }
  }

  return send(res, 200, { ok: true });
};
