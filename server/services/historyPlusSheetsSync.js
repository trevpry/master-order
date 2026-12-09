const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { historicalDate, youtubeVideoUrl } = require('./historyVideoAiReviewService');

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MAX_CELL_LENGTH = 50000;
const APPEND_BATCH_SIZE = 500;
const SHEETS = {
  videos: { title: 'Videos', header: ['ID', 'Title', 'URL', 'Event ID'] },
  events: { title: 'Events', header: ['ID', 'Title', 'Start Date', 'End Date', 'AI Matching Metadata', 'Category'] }
};
const DEFAULT_CATEGORY = 'Uncategorized';

// Normalizes a date typed into the sheet to the app's format (e.g. 793 -> 0793, 23-04-1014 -> 1014-04-23).
function isNoEvent(value) {
  return /^no[\s_-]*event$/i.test(value.trim());
}

function sheetDate(value) {
  const text = String(value).trim();
  const date = historicalDate(text);
  const year = `${date.year < 0 ? '-' : ''}${String(Math.abs(date.year)).padStart(4, '0')}`;
  const two = number => String(number).padStart(2, '0');
  const precision = /^-?\d+(-\d{2})?(-\d{2})?$/.exec(text);
  if (!precision) return `${year}-${two(date.month)}-${two(date.day)}`;
  return `${year}${precision[1] ? `-${two(date.month)}` : ''}${precision[2] ? `-${two(date.day)}` : ''}`;
}

function dateKey(date) {
  return (date.year < 0 ? date.year + 1 : date.year) * 10000 + date.month * 100 + date.day;
}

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

  isEnabled() {
    return this.env.NODE_ENV === 'production' && this.env.HISTORY_PLUS_SHEETS_ENABLED === 'true';
  }

  assertEnabled() {
    if (!this.isEnabled()) {
      throw new Error('History Plus Google Sheets sync is disabled outside an opted-in production deployment');
    }
  }

  start() {
    if (this.timer) return;
    if (!this.isEnabled()) {
      console.log('History Plus Google Sheets sync disabled (requires NODE_ENV=production and HISTORY_PLUS_SHEETS_ENABLED=true)');
      return;
    }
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
    if (!this.isEnabled()) return { skipped: true, reason: 'disabled outside an opted-in production deployment' };
    const config = this.config();
    if (!config) return { skipped: true };
    this.spreadsheetId = config.spreadsheetId;
    this.key = config.key;
    await this.ensureSheets();
    const importedEvents = await this.importNewEvents();
    const assignments = await this.importVideoAssignments();
    const events = await this.syncEvents();
    const videos = await this.syncVideos();
    return { importedEvents, assignments, events, videos };
  }

  async accessToken() {
    this.assertEnabled();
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
    this.assertEnabled();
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
    const spreadsheet = await this.request('GET', '?fields=sheets.properties(title,sheetId)');
    this.sheetIds = new Map((spreadsheet.sheets || []).map(sheet => [sheet.properties.title, sheet.properties.sheetId]));
    const missing = Object.values(SHEETS).filter(sheet => !this.sheetIds.has(sheet.title));
    if (missing.length) {
      const result = await this.request('POST', ':batchUpdate', {
        requests: missing.map(sheet => ({ addSheet: { properties: { title: sheet.title } } }))
      });
      (result.replies || []).forEach(reply => {
        const properties = reply.addSheet?.properties;
        if (properties) this.sheetIds.set(properties.title, properties.sheetId);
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

  async readValues(sheet) {
    const last = columnLetter(sheet.header.length);
    const rows = (await this.request('GET', `/values/${this.range(sheet, `A2:${last}`)}`)).values || [];
    return rows.map((row, index) => ({
      rowNumber: index + 2,
      values: sheet.header.map((_, column) => String(row[column] ?? ''))
    }));
  }

  async readRows(sheet) {
    const byId = new Map();
    for (const row of await this.readValues(sheet)) {
      const id = row.values[0].trim();
      if (/^\d+$/.test(id) && !byId.has(id)) byId.set(id, row);
    }
    return byId;
  }

  // Events tab rows with a title and either no ID or an ID above every known event ID
  // (e.g. one guessed by an AI) are new events to create in History Plus.
  async importNewEvents() {
    const sheet = SHEETS.events;
    const highest = (await this.prisma.historicalEvent.aggregate({ _max: { id: true } }))._max.id || 0;
    const knownMax = Math.max(highest, this.readState().maxEventId || 0);
    const remapped = new Map();
    let created = 0;
    for (const { rowNumber, values } of await this.readValues(sheet)) {
      const [id, rawTitle, rawStart, rawEnd, metadata, rawCategory] = values.map(value => value.trim());
      if (!rawTitle || (/^\d+$/.test(id) && Number(id) <= knownMax)) continue;
      let data;
      try {
        if (!rawStart) throw new Error('Start Date is required');
        const startDate = sheetDate(rawStart);
        const endDate = rawEnd ? sheetDate(rawEnd) : null;
        if (endDate && dateKey(historicalDate(endDate, true)) < dateKey(historicalDate(startDate))) {
          throw new Error('End Date is before Start Date');
        }
        data = {
          title: rawTitle,
          startDate,
          endDate,
          details: metadata ? `## AI Matching Metadata\n${metadata}` : null,
          category: rawCategory || DEFAULT_CATEGORY
        };
      } catch (error) {
        console.warn(`History Plus Google Sheets: skipped new event "${rawTitle}" in Events row ${rowNumber}: ${error.message}`);
        continue;
      }
      const event = await this.createEvent(data);
      if (id !== String(event.id)) {
        await this.request('PUT', `/values/${this.range(sheet, `A${rowNumber}`)}?valueInputOption=RAW`, { values: [[String(event.id)]] });
        if (id && !remapped.has(id)) remapped.set(id, String(event.id));
      }
      if (event.created) {
        created += 1;
        console.log(`History Plus Google Sheets: created event ${event.id} "${data.title}"`);
      }
    }
    if (remapped.size) await this.remapVideoEventIds(remapped);
    return { created };
  }

  // Points Videos rows that referenced a placeholder event ID at the event's real ID.
  async remapVideoEventIds(remapped) {
    const sheet = SHEETS.videos;
    const data = (await this.readValues(sheet))
      .filter(({ values }) => remapped.has(values[3].trim()))
      .map(({ rowNumber, values }) => ({ range: `'${sheet.title}'!D${rowNumber}`, values: [[remapped.get(values[3].trim())]] }));
    for (let i = 0; i < data.length; i += APPEND_BATCH_SIZE) {
      await this.request('POST', '/values:batchUpdate', { valueInputOption: 'RAW', data: data.slice(i, i + APPEND_BATCH_SIZE) });
    }
  }

  async createEvent(data) {
    const duplicate = await this.prisma.historicalEvent.findFirst({
      where: { title: data.title, startDate: data.startDate, hidden: false },
      select: { id: true }
    });
    if (duplicate) return { id: duplicate.id, created: false };
    const create = () => this.prisma.$transaction(async tx => {
      if (!(await tx.historyCategory.findUnique({ where: { name: data.category } }))) {
        await tx.historyCategory.create({
          data: { name: data.category, description: 'Created from the History Plus Google Sheet', color: '#3B82F6' }
        });
      }
      return tx.historicalEvent.create({ data, select: { id: true } });
    });
    try {
      return { id: (await create()).id, created: true };
    } catch (error) {
      if (error.code !== 'P2002' || !error.meta?.target?.includes('id')) throw error;
      await this.prisma.$executeRaw`
        SELECT setval('public."HistoricalEvent_id_seq"', COALESCE((SELECT MAX(id) FROM "HistoricalEvent"), 1), true);
      `;
      return { id: (await create()).id, created: true };
    }
  }

  // Videos tab rows with an Event ID are assigned to that event, then removed from the sheet.
  // An Event ID of "No Event" deletes the video (soft delete, like the app) and removes the row.
  async importVideoAssignments() {
    const sheet = SHEETS.videos;
    const assigned = new Map();
    let deleted = 0;
    let assignedCount = 0;
    for (const { rowNumber, values } of await this.readValues(sheet)) {
      const videoId = values[0].trim();
      const eventId = values[3].trim();
      if (!/^\d+$/.test(videoId) || !eventId) continue;
      const skip = reason => console.warn(`History Plus Google Sheets: skipped Videos row ${rowNumber} (video ${videoId}): ${reason}`);
      if (isNoEvent(eventId)) {
        const { count } = await this.prisma.historyVideo.updateMany({ where: { id: Number(videoId), deleted: false }, data: { deleted: true } });
        await this.prisma.historyVideoAiReview.updateMany({
          where: { videoId: Number(videoId), status: { in: ['queued', 'ready', 'failed'] } },
          data: { status: 'dismissed' }
        });
        deleted += count;
        assigned.set(videoId, eventId);
        console.log(`History Plus Google Sheets: ${count ? 'deleted' : 'removed row for already-deleted'} video ${videoId} (No Event)`);
        continue;
      }
      if (!/^\d+$/.test(eventId)) { skip(`Event ID "${eventId}" is not a number`); continue; }
      const [video, event] = await Promise.all([
        this.prisma.historyVideo.findFirst({ where: { id: Number(videoId), deleted: false }, select: { id: true } }),
        this.prisma.historicalEvent.findFirst({ where: { id: Number(eventId), hidden: false }, select: { id: true } })
      ]);
      if (!video) { skip('video not found'); continue; }
      if (!event) { skip(`event ${eventId} not found`); continue; }
      await this.prisma.$transaction(async tx => {
        await tx.historyVideo.update({ where: { id: video.id }, data: { eventId: event.id, assignedByAI: true } });
        await tx.user_event_reviews.updateMany({
          where: { eventId: event.id, reviewed: true },
          data: { reviewed: false, reviewedAt: null, updatedAt: new Date() }
        });
        await tx.historyVideoAiReview.updateMany({
          where: { videoId: video.id, status: { in: ['queued', 'ready', 'failed'] } },
          data: { status: 'dismissed' }
        });
      });
      assigned.set(videoId, eventId);
      assignedCount += 1;
      console.log(`History Plus Google Sheets: assigned video ${videoId} to event ${eventId}`);
    }
    if (assigned.size) await this.deleteAssignedRows(sheet, assigned);
    return { assigned: assignedCount, deleted };
  }

  async deleteAssignedRows(sheet, assigned) {
    // Re-read so rows that moved or changed since the assignment pass are not deleted by mistake.
    await this.deleteRows(sheet, (await this.readValues(sheet))
      .filter(({ values }) => assigned.get(values[0].trim()) === values[3].trim())
      .map(row => row.rowNumber));
  }

  async deleteRows(sheet, rowNumbers) {
    if (!rowNumbers.length) return;
    // Delete bottom-up, merging adjacent rows, so earlier deletions don't shift later ones.
    const ranges = [];
    for (const rowNumber of [...rowNumbers].sort((a, b) => b - a)) {
      const previous = ranges.at(-1);
      if (previous && previous.startIndex === rowNumber) previous.startIndex -= 1;
      else ranges.push({ startIndex: rowNumber - 1, endIndex: rowNumber });
    }
    await this.request('POST', ':batchUpdate', {
      requests: ranges.map(range => ({
        deleteDimension: { range: { sheetId: this.sheetIds.get(sheet.title), dimension: 'ROWS', ...range } }
      }))
    });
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
      select: { id: true, title: true, startDate: true, endDate: true, details: true, category: true },
      orderBy: { id: 'asc' }
    });
    const additions = [];
    const updates = [];
    for (const event of events) {
      const row = [event.id, event.title, event.startDate, event.endDate, aiMatchingMetadata(event.details), event.category].map(cell);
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
    const maxEventId = Math.max(0, ...events.map(event => event.id));
    if (maxEventId > (this.readState().maxEventId || 0)) this.writeState({ maxEventId });
    return { added: additions.length, updated: updates.length };
  }

  readState() {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) || {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw new Error(`Cannot read ${this.stateFile}: ${error.message}`);
    }
  }

  writeState(changes) {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, `${JSON.stringify({ ...this.readState(), ...changes }, null, 2)}\n`);
  }

  // Mirrors all unassigned YouTube videos; missing ones are inserted at the top, newest first.
  async syncVideos() {
    const sheet = SHEETS.videos;
    const videos = (await this.prisma.historyVideo.findMany({
      where: { deleted: false, eventId: null },
      select: { id: true, title: true, url: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
    })).filter(video => youtubeVideoUrl(video.url));
    const unassigned = new Set(videos.map(video => String(video.id)));
    const rows = await this.readValues(sheet);
    const stale = rows.filter(({ values }) => /^\d+$/.test(values[0].trim()) && !unassigned.has(values[0].trim()));
    await this.deleteRows(sheet, stale.map(row => row.rowNumber));
    const listed = new Set(rows.map(({ values }) => values[0].trim()));
    const additions = videos
      .filter(video => !listed.has(String(video.id)))
      .map(video => [video.id, video.title, video.url].map(cell));
    await this.prepend(sheet, additions);
    return { added: additions.length, removed: stale.length };
  }

  async prepend(sheet, rows) {
    if (!rows.length) return;
    await this.request('POST', ':batchUpdate', {
      requests: [{
        insertDimension: {
          range: { sheetId: this.sheetIds.get(sheet.title), dimension: 'ROWS', startIndex: 1, endIndex: 1 + rows.length },
          inheritFromBefore: false
        }
      }]
    });
    const last = columnLetter(rows[0].length);
    for (let i = 0; i < rows.length; i += APPEND_BATCH_SIZE) {
      const chunk = rows.slice(i, i + APPEND_BATCH_SIZE);
      await this.request('PUT', `/values/${this.range(sheet, `A${i + 2}:${last}${i + 1 + chunk.length}`)}?valueInputOption=RAW`, { values: chunk });
    }
  }
}

module.exports = { HistoryPlusSheetsSync, aiMatchingMetadata };
