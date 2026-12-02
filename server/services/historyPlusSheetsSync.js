const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MAX_CELL_LENGTH = 50000;
const APPEND_BATCH_SIZE = 500;
const SHEETS = {
  videos: { title: 'Videos', header: ['ID', 'Title', 'URL'] },
  events: { title: 'Events', header: ['ID', 'Title', 'Start Date', 'End Date', 'AI Matching Metadata'] }
};

function columnLetter(count) {
  return String.fromCharCode(64 + count);
}

function cell(value) {
  const text = value == null ? '' : String(value);
  return text.length > MAX_CELL_LENGTH ? text.slice(0, MAX_CELL_LENGTH) : text;
}

function aiMatchingMetadata(details) {
  const text = String(details || '').replace(/\r\n/g, '\n');
  const heading = /^(#{1,6})\s*AI Matching Metadata\s*#*\s*$/im.exec(text);
  if (!heading) return text.trim();
  const level = heading[1].length;
  const rest = text.slice(heading.index + heading[0].length);
  const next = new RegExp(`^#{1,${level}}\\s+\\S`, 'm').exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
}

class HistoryPlusSheetsSync {
  constructor(prisma, {
    env = process.env,
    fetchImpl = (...args) => fetch(...args),
    readFile = file => fs.readFileSync(file, 'utf8'),
    stateFile = env.HISTORY_PLUS_SHEETS_STATE_FILE || path.join(__dirname, '..', 'data', 'history-plus-sheets-sync.json'),
    now = () => new Date()
  } = {}) {
    this.prisma = prisma;
    this.env = env;
    this.fetch = fetchImpl;
    this.readFile = readFile;
    this.stateFile = stateFile;
    this.now = now;
    this.token = null;
    this.running = null;
    this.timer = null;
  }

  config() {
    const spreadsheetId = (this.env.HISTORY_PLUS_SHEETS_SPREADSHEET_ID || '').trim();
    const keyFile = (this.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || '').trim();
    if (!spreadsheetId || !keyFile) return null;
    const key = JSON.parse(this.readFile(keyFile));
    if (!key.client_email || !key.private_key) {
      throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY_FILE must contain client_email and private_key');
    }
    return { spreadsheetId, key };
  }

  start() {
    if (this.timer) return;
    let config;
    try {
      config = this.config();
    } catch (error) {
      console.error('History Plus Google Sheets sync is misconfigured:', error.message);
      return;
    }
    if (!config) {
      console.log('History Plus Google Sheets sync disabled (set HISTORY_PLUS_SHEETS_SPREADSHEET_ID and GOOGLE_SERVICE_ACCOUNT_KEY_FILE)');
      return;
    }
    const interval = Math.max(10000, Number(this.env.HISTORY_PLUS_SHEETS_SYNC_INTERVAL_MS) || 60000);
    const run = () => this.sync().catch(error => console.error('History Plus Google Sheets sync failed:', error.message));
    this.timer = setInterval(run, interval);
    this.timer.unref?.();
    run();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  sync() {
    this.running ||= this.syncOnce().finally(() => { this.running = null; });
    return this.running;
  }

  async syncOnce() {
    const config = this.config();
    if (!config) return { skipped: true };
    this.spreadsheetId = config.spreadsheetId;
    this.key = config.key;
    await this.ensureSheets();
    const events = await this.syncEvents();
    const videos = await this.syncVideos();
    return { events, videos };
  }

  async accessToken() {
    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    if (this.token && this.token.expiresAt - 60 > nowSeconds && this.token.email === this.key.client_email) {
      return this.token.value;
    }
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      iss: this.key.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600
    })}`;
    const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(this.key.private_key, 'base64url');
    const response = await this.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`
      })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Google authentication failed (${response.status}): ${body.error_description || body.error || 'unknown error'}`);
    this.token = { value: body.access_token, expiresAt: nowSeconds + (body.expires_in || 3600), email: this.key.client_email };
    return this.token.value;
  }

  async request(method, suffix, body) {
    const response = await this.fetch(`${SHEETS_API}/${encodeURIComponent(this.spreadsheetId)}${suffix}`, {
      method,
      headers: { Authorization: `Bearer ${await this.accessToken()}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Google Sheets request failed (${response.status}): ${result.error?.message || 'unknown error'}`);
    return result;
  }

  range(sheet, a1) {
    return encodeURIComponent(`'${sheet.title}'!${a1}`);
  }

  async ensureSheets() {
    const spreadsheet = await this.request('GET', '?fields=sheets.properties.title');
    const existing = new Set((spreadsheet.sheets || []).map(sheet => sheet.properties.title));
    const missing = Object.values(SHEETS).filter(sheet => !existing.has(sheet.title));
    if (missing.length) {
      await this.request('POST', ':batchUpdate', {
        requests: missing.map(sheet => ({ addSheet: { properties: { title: sheet.title } } }))
      });
    }
    for (const sheet of Object.values(SHEETS)) {
      const last = columnLetter(sheet.header.length);
      const current = (await this.request('GET', `/values/${this.range(sheet, `A1:${last}1`)}`)).values?.[0] || [];
      if (sheet.header.some((title, index) => current[index] !== title)) {
        await this.request('PUT', `/values/${this.range(sheet, `A1:${last}1`)}?valueInputOption=RAW`, { values: [sheet.header] });
      }
    }
  }

  async readRows(sheet) {
    const last = columnLetter(sheet.header.length);
    const rows = (await this.request('GET', `/values/${this.range(sheet, `A2:${last}`)}`)).values || [];
    const byId = new Map();
    rows.forEach((row, index) => {
      const id = String(row[0] || '').trim();
      if (/^\d+$/.test(id) && !byId.has(id)) {
        byId.set(id, { rowNumber: index + 2, values: sheet.header.map((_, column) => row[column] ?? '') });
      }
    });
    return byId;
  }

  async append(sheet, rows) {
    for (let i = 0; i < rows.length; i += APPEND_BATCH_SIZE) {
      await this.request(
        'POST',
        `/values/${this.range(sheet, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
        { values: rows.slice(i, i + APPEND_BATCH_SIZE) }
      );
    }
  }

  async syncEvents() {
    const sheet = SHEETS.events;
    const existing = await this.readRows(sheet);
    const events = await this.prisma.historicalEvent.findMany({
      where: { hidden: false },
      select: { id: true, title: true, startDate: true, endDate: true, details: true },
      orderBy: { id: 'asc' }
    });
    const additions = [];
    const updates = [];
    for (const event of events) {
      const row = [event.id, event.title, event.startDate, event.endDate, aiMatchingMetadata(event.details)].map(cell);
      const current = existing.get(String(event.id));
      if (!current) {
        additions.push(row);
      } else if (row.some((value, index) => value !== current.values[index])) {
        updates.push({ range: `'${sheet.title}'!A${current.rowNumber}:${columnLetter(row.length)}${current.rowNumber}`, values: [row] });
      }
    }
    for (let i = 0; i < updates.length; i += APPEND_BATCH_SIZE) {
      await this.request('POST', '/values:batchUpdate', { valueInputOption: 'RAW', data: updates.slice(i, i + APPEND_BATCH_SIZE) });
    }
    await this.append(sheet, additions);
    return { added: additions.length, updated: updates.length };
  }

  videosSince() {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const since = new Date(state.videosSince);
      if (!Number.isNaN(since.getTime())) return since;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`Cannot read ${this.stateFile}: ${error.message}`);
    }
    const since = this.now();
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, `${JSON.stringify({ videosSince: since.toISOString() }, null, 2)}\n`);
    return since;
  }

  async syncVideos() {
    const sheet = SHEETS.videos;
    const since = this.videosSince();
    const existing = await this.readRows(sheet);
    const videos = await this.prisma.historyVideo.findMany({
      where: { deleted: false, createdAt: { gte: since } },
      select: { id: true, title: true, url: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    const additions = videos
      .filter(video => !existing.has(String(video.id)))
      .map(video => [video.id, video.title, video.url].map(cell));
    await this.append(sheet, additions);
    return { added: additions.length };
  }
}

module.exports = { HistoryPlusSheetsSync, aiMatchingMetadata };
