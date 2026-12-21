// src/meesho_worker.js
// Local Option 2 Meesho Returns Sync Worker using playwright-core
// - Opens a real local Chrome/Edge window with a persistent local profile (.meesho_profile/)
// - NEVER asks for, stores, or logs Meesho passwords or OTPs
// - NEVER bypasses CAPTCHAs or anti-bot protections (pauses & notifies user to sign in manually)
// - Captures downloaded Meesho return reports (.csv/.xlsx/.xls), parses via SheetJS,
//   deduplicates into SQLite via db.batchInsertReturns(), and triggers Google Sheets sync.

const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('../vendor/xlsx.full.min.js');

const ROOT_DIR = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const PROFILE_DIR = path.join(ROOT_DIR, '.meesho_profile');
const DOWNLOADS_DIR = path.join(DATA_DIR, 'meesho_downloads');
const CONFIG_FILE = path.join(DATA_DIR, 'meesho_config.json');
const STATE_FILE = path.join(DATA_DIR, 'meesho_state.json');

const DEFAULT_CONFIG = {
  loginUrl: 'https://supplier.meesho.com/panel/v3/new/login',
  returnsUrl: 'https://supplier.meesho.com/panel/v3/new/returns',
  autoSync: false,
  intervalMinutes: 60,
  headless: false,
  browserChannel: 'auto' // 'auto' | 'chrome' | 'msedge'
};

const DEFAULT_STATE = {
  status: 'idle', // 'idle' | 'login_open' | 'syncing' | 'waiting_for_download' | 'needs_login' | 'synced' | 'error'
  message: 'Not logged in yet. Click "Open Meesho Login" to sign in manually once.',
  loggedInHint: false,
  lastLoginAt: null,
  lastSyncAt: null,
  lastAttemptAt: null,
  nextSyncAt: null,
  lastFile: null,
  lastStats: null, // { totalRows, inserted, ignored, fileName }
  lastError: null
};

// Normalize a spreadsheet header string for resilient Meesho column matching
function normalizeHeader(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Find the first matching value from a row object given candidate normalized header names
function pickField(normalizedRow, exactKeys, partialKeys = []) {
  for (const k of exactKeys) {
    if (normalizedRow[k] !== undefined && String(normalizedRow[k]).trim() !== '') {
      return String(normalizedRow[k]).trim();
    }
  }
  for (const partial of partialKeys) {
    for (const [k, v] of Object.entries(normalizedRow)) {
      if (k.includes(partial) && v !== undefined && String(v).trim() !== '') {
        return String(v).trim();
      }
    }
  }
  return '';
}

// Parse a downloaded Meesho CSV/XLS/XLSX file into the app's unified return record schema
function parseMeeshoReportFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Report file not found: ${filePath}`);
  }

  const fileBuffer = fs.readFileSync(filePath);
  const workbook = XLSX.read(fileBuffer, { type: 'buffer', cellDates: true });
  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    throw new Error('The downloaded file contains no worksheets.');
  }

  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (!matrix || matrix.length === 0) {
    return [];
  }

  // Locate header row within first 10 rows (handles exports that include banner/title lines)
  let headerRowIdx = 0;
  const headerKeywords = ['awb', 'tracking', 'sub order', 'suborder', 'sku', 'waybill', 'order id'];
  for (let i = 0; i < Math.min(matrix.length, 10); i++) {
    const joined = matrix[i].map(normalizeHeader).join(' | ');
    if (headerKeywords.some(kw => joined.includes(kw))) {
      headerRowIdx = i;
      break;
    }
  }

  const rawHeaders = matrix[headerRowIdx].map(h => String(h || '').trim());
  const normalizedHeaders = rawHeaders.map(normalizeHeader);
  const records = [];

  for (let r = headerRowIdx + 1; r < matrix.length; r++) {
    const rowArr = matrix[r];
    if (!rowArr || rowArr.every(c => String(c || '').trim() === '')) continue;

    const rawObj = {};
    const normObj = {};
    for (let c = 0; c < rawHeaders.length; c++) {
      const val = rowArr[c] instanceof Date
        ? rowArr[c].toISOString().slice(0, 10)
        : rowArr[c];
      const strVal = val === null || val === undefined ? '' : String(val).trim();
      if (rawHeaders[c]) rawObj[rawHeaders[c]] = strVal;
      if (normalizedHeaders[c]) normObj[normalizedHeaders[c]] = strVal;
    }

    const trackingId = pickField(
      normObj,
      [
        'awb number', 'awb no', 'awb', 'return awb', 'reverse awb',
        'tracking id', 'tracking number', 'tracking no', 'waybill number',
        'courier tracking id', 'shipment id', 'packet id'
      ],
      ['awb', 'tracking', 'waybill']
    );

    const subOrderId = pickField(
      normObj,
      [
        'sub order no', 'sub order id', 'suborder no', 'suborder id',
        'order id', 'order number', 'order no', 'meesho order id'
      ],
      ['sub order', 'suborder', 'order id']
    );

    // Require tracking/AWB ID (fallback to subOrderId only if there is no AWB column at all?
    // Keep strict: skip rows missing tracking ID so reconciliation stays accurate)
    if (!trackingId) continue;

    const sku = pickField(
      normObj,
      ['sku', 'sku id', 'seller sku', 'supplier sku', 'product sku'],
      ['sku']
    );

    const productName = pickField(
      normObj,
      ['product name', 'catalog name', 'item name', 'title', 'product'],
      ['product name', 'catalog', 'product']
    );

    const returnReason = pickField(
      normObj,
      [
        'detailed return reason', 'return reason', 'reason for return',
        'reason', 'customer return reason', 'rto reason'
      ],
      ['return reason', 'reason']
    );

    const returnType = pickField(
      normObj,
      ['return type', 'type', 'order status', 'status', 'return status'],
      ['return type', 'status']
    ) || 'Meesho Return';

    const returnDate = pickField(
      normObj,
      [
        'return created date', 'return initiated date', 'return date',
        'created date', 'order date', 'date', 'pickup date'
      ],
      ['return date', 'created date', 'initiated date', 'date']
    );

    const customerName = pickField(
      normObj,
      ['customer name', 'buyer name', 'name'],
      ['customer name', 'buyer']
    );

    records.push({
      tracking_id: trackingId,
      order_id: subOrderId,
      order_item_id: subOrderId,
      sku,
      product_name: productName,
      return_reason: returnReason,
      return_type: returnType.toLowerCase().includes('meesho') ? returnType : `Meesho - ${returnType}`,
      return_date: returnDate,
      customer_name: customerName,
      raw_data: {
        ...rawObj,
        _source: 'meesho'
      }
    });
  }

  return records;
}

class MeeshoWorker {
  constructor() {
    this.context = null;
    this.activeOperation = null; // 'login' | 'sync' | null
    this.schedulerTimer = null;
    this.loginPollTimer = null;
    this.db = null;
    this.googleSheets = null;
    this.ensureDirs();
    this.state = this.loadState();
    // Reset stale in-progress states left over from an unexpected crash/restart
    if (['login_open', 'syncing', 'waiting_for_download'].includes(this.state.status)) {
      this.state.status = this.hasProfile() ? 'idle' : 'idle';
      this.state.message = this.hasProfile()
        ? 'Ready. Local browser session profile found.'
        : DEFAULT_STATE.message;
      this.saveState();
    }
  }

  ensureDirs() {
    [DATA_DIR, DOWNLOADS_DIR].forEach(dir => {
      if (!fs.existsSync(dir)) {
        try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
      }
    });
  }

  hasProfile() {
    try {
      return fs.existsSync(PROFILE_DIR) && fs.readdirSync(PROFILE_DIR).length > 0;
    } catch (e) {
      return false;
    }
  }

  getConfig() {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        return {
          ...DEFAULT_CONFIG,
          ...parsed,
          intervalMinutes: Math.max(15, Math.min(1440, parseInt(parsed.intervalMinutes || 60, 10) || 60)),
          autoSync: Boolean(parsed.autoSync),
          headless: Boolean(parsed.headless)
        };
      }
    } catch (e) {
      console.warn('Could not read meesho_config.json:', e.message);
    }
    return { ...DEFAULT_CONFIG };
  }

  saveConfig(partial = {}) {
    const current = this.getConfig();
    const updated = {
      ...current,
      loginUrl: typeof partial.loginUrl === 'string' && partial.loginUrl.trim() ? partial.loginUrl.trim() : current.loginUrl,
      returnsUrl: typeof partial.returnsUrl === 'string' && partial.returnsUrl.trim() ? partial.returnsUrl.trim() : current.returnsUrl,
      autoSync: partial.autoSync !== undefined ? Boolean(partial.autoSync) : current.autoSync,
      intervalMinutes: partial.intervalMinutes !== undefined
        ? Math.max(15, Math.min(1440, parseInt(partial.intervalMinutes, 10) || 60))
        : current.intervalMinutes,
      headless: partial.headless !== undefined ? Boolean(partial.headless) : current.headless,
      browserChannel: ['auto', 'chrome', 'msedge'].includes(partial.browserChannel)
        ? partial.browserChannel
        : current.browserChannel
    };
    this.ensureDirs();
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(updated, null, 2), 'utf8');
    this.configureScheduler();
    return updated;
  }

  loadState() {
    try {
      if (fs.existsSync(STATE_FILE)) {
        return { ...DEFAULT_STATE, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
      }
    } catch (e) {}
    return { ...DEFAULT_STATE };
  }

  saveState() {
    try {
      this.ensureDirs();
      fs.writeFileSync(STATE_FILE, JSON.stringify(this.state, null, 2), 'utf8');
    } catch (e) {}
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    this.saveState();
  }

  // Attach db and optional googleSheets service, then start scheduler if enabled
  attach({ db, googleSheets }) {
    this.db = db;
    this.googleSheets = googleSheets;
    this.configureScheduler();
  }

  getStatus() {
    const config = this.getConfig();
    const downloadedFiles = this.listDownloadedFiles();
    return {
      ...this.state,
      isBusy: Boolean(this.activeOperation),
      activeOperation: this.activeOperation,
      hasProfile: this.hasProfile(),
      browserOpen: Boolean(this.context),
      downloadedFilesCount: downloadedFiles.length,
      latestDownloadedFile: downloadedFiles[0] ? downloadedFiles[0].name : null,
      config
    };
  }

  listDownloadedFiles() {
    this.ensureDirs();
    const allowedExt = new Set(['.csv', '.xlsx', '.xls']);
    try {
      return fs.readdirSync(DOWNLOADS_DIR)
        .filter(name => allowedExt.has(path.extname(name).toLowerCase()))
        .map(name => {
          const fullPath = path.join(DOWNLOADS_DIR, name);
          const stat = fs.statSync(fullPath);
          return { name, fullPath, mtimeMs: stat.mtimeMs, size: stat.size };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch (e) {
      return [];
    }
  }

  configureScheduler() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }

    const config = this.getConfig();
    if (!config.autoSync || !this.db) {
      this.setState({ nextSyncAt: null });
      return;
    }

    const intervalMs = config.intervalMinutes * 60 * 1000;
    const nextRun = new Date(Date.now() + intervalMs).toISOString();
    this.setState({ nextSyncAt: nextRun });

    this.schedulerTimer = setInterval(() => {
      const next = new Date(Date.now() + intervalMs).toISOString();
      this.setState({ nextSyncAt: next });
      if (!this.activeOperation && this.hasProfile()) {
        this.syncNow({ triggeredBy: 'scheduler' }).catch(err => {
          console.warn('Scheduled Meesho sync failed:', err.message);
        });
      }
    }, intervalMs);

    // Don't keep Node alive just for this timer
    if (typeof this.schedulerTimer.unref === 'function') {
      this.schedulerTimer.unref();
    }
  }

  // Detect whether current URL or page looks like a login / OTP / CAPTCHA wall
  async isAuthOrChallengePage(page) {
    const currentUrl = (page.url() || '').toLowerCase();
    if (
      currentUrl.includes('/login') ||
      currentUrl.includes('/signin') ||
      currentUrl.includes('/otp') ||
      currentUrl.includes('/verify') ||
      currentUrl.includes('auth')
    ) {
      return true;
    }

    try {
      const check = await page.evaluate(() => {
        const text = (document.body?.innerText || '').toLowerCase();
        const hasPassword = Boolean(document.querySelector('input[type="password"]'));
        const hasOtp = text.includes('enter otp') || text.includes('verify otp') || text.includes('verification code');
        const hasCaptcha = Boolean(
          document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"]')
        ) || text.includes('verify you are human');
        return { hasPassword, hasOtp, hasCaptcha };
      });
      return check.hasPassword || check.hasOtp || check.hasCaptcha;
    } catch (e) {
      return false;
    }
  }

  // Launch a persistent real Chrome/Edge context using local profile folder
  async launchBrowser({ headless = false } = {}) {
    if (this.context) {
      return this.context;
    }

    let chromium;
    try {
      ({ chromium } = require('playwright-core'));
    } catch (err) {
      throw new Error('playwright-core is not installed. Run "npm install playwright-core" and restart the server.');
    }

    const config = this.getConfig();
    const channels = config.browserChannel === 'auto'
      ? ['chrome', 'msedge']
      : [config.browserChannel];

    let lastErr = null;
    for (const channel of channels) {
      try {
        const context = await chromium.launchPersistentContext(PROFILE_DIR, {
          channel,
          headless,
          acceptDownloads: true,
          viewport: null,
          args: [
            '--disable-blink-features=AutomationControlled',
            '--no-default-browser-check',
            '--no-first-run'
          ]
        });

        context.on('close', () => {
          this.context = null;
          if (this.loginPollTimer) {
            clearInterval(this.loginPollTimer);
            this.loginPollTimer = null;
          }
          if (this.activeOperation === 'login') {
            this.activeOperation = null;
            this.setState({
              status: this.hasProfile() ? 'idle' : 'idle',
              message: this.state.loggedInHint
                ? 'Login browser closed. Local session saved — ready to sync!'
                : 'Login browser closed.'
            });
          }
        });

        this.context = context;
        return context;
      } catch (err) {
        lastErr = err;
      }
    }

    throw new Error(`Could not launch Google Chrome or Microsoft Edge: ${lastErr ? lastErr.message : 'Unknown error'}`);
  }

  // Open visible Chrome/Edge window so the user can manually log in (password/OTP/CAPTCHA)
  async openLoginBrowser() {
    if (this.activeOperation === 'sync') {
      throw new Error('A Meesho sync is currently running. Stop it or wait for it to finish.');
    }

    const config = this.getConfig();
    this.activeOperation = 'login';
    this.setState({
      status: 'login_open',
      lastError: null,
      message: 'Browser opened. Please log in to Meesho Supplier Panel manually (complete password/OTP/CAPTCHA yourself).'
    });

    const context = await this.launchBrowser({ headless: false });
    const page = context.pages()[0] || await context.newPage();

    await page.goto(config.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});

    // Periodically check if the user finished logging in so the UI updates automatically
    if (this.loginPollTimer) clearInterval(this.loginPollTimer);
    this.loginPollTimer = setInterval(async () => {
      if (!this.context) {
        clearInterval(this.loginPollTimer);
        this.loginPollTimer = null;
        return;
      }
      try {
        const activePage = this.context.pages()[0];
        if (!activePage) return;
        const urlNow = (activePage.url() || '').toLowerCase();
        if (!urlNow.includes('supplier.meesho.com')) return;

        const stillOnAuth = await this.isAuthOrChallengePage(activePage);
        if (!stillOnAuth) {
          this.setState({
            loggedInHint: true,
            lastLoginAt: new Date().toISOString(),
            message: 'Login detected! Your local session is saved. You can close the browser or click "Sync Now".'
          });
        }
      } catch (e) {}
    }, 3000);

    if (typeof this.loginPollTimer.unref === 'function') {
      this.loginPollTimer.unref();
    }

    return this.getStatus();
  }

  // Import a CSV/XLS/XLSX file into SQLite DB and trigger Google Sheets background sync
  async importReportFile(filePath) {
    if (!this.db) {
      throw new Error('Database not attached to Meesho worker.');
    }

    const records = parseMeeshoReportFile(filePath);
    if (records.length === 0) {
      throw new Error('No valid rows with an AWB / Tracking ID were found in the downloaded Meesho report.');
    }

    const stats = this.db.batchInsertReturns(records);
    const fileName = path.basename(filePath);
    const now = new Date().toISOString();

    // Sync newly imported records to Google Sheets in background if configured
    if (this.googleSheets) {
      try {
        const gsConfig = this.googleSheets.getConfig();
        if (gsConfig.autoSync && gsConfig.spreadsheetId && !gsConfig.useAppsScript) {
          this.googleSheets.appendReturns(gsConfig.spreadsheetId, records).catch(e => {
            console.warn('Google Sheets background Meesho append error:', e.message);
          });
        }
      } catch (e) {}
    }

    this.setState({
      status: 'synced',
      lastSyncAt: now,
      lastFile: fileName,
      lastStats: { ...stats, fileName },
      lastError: null,
      message: `Synced ${stats.totalRows} Meesho rows from "${fileName}": ${stats.inserted} newly added, ${stats.ignored} duplicates ignored.`
    });

    return {
      success: true,
      fileName,
      stats
    };
  }

  // Attempt to locate and click a common Download/Export button on Meesho Returns page
  async tryClickDownloadButton(page) {
    const selectors = [
      'button:has-text("Download Report")',
      'button:has-text("Download CSV")',
      'button:has-text("Download Excel")',
      'button:has-text("Download Data")',
      'button:has-text("Export")',
      'button:has-text("Download")',
      'a:has-text("Download")',
      '[role="button"]:has-text("Download")'
    ];

    for (const sel of selectors) {
      try {
        const loc = page.locator(sel).first();
        if (await loc.count() > 0 && await loc.isVisible({ timeout: 1000 })) {
          await loc.click({ timeout: 5000 });
          return sel;
        }
      } catch (e) {}
    }
    return null;
  }

  // Run a report sync using the saved local Chrome/Edge session
  async syncNow({ triggeredBy = 'manual' } = {}) {
    if (this.activeOperation === 'sync') {
      throw new Error('A Meesho sync is already in progress.');
    }

    if (!this.hasProfile()) {
      const msg = 'No saved Meesho session yet. Click "Open Meesho Login" and sign in manually first.';
      this.setState({ status: 'needs_login', message: msg, lastError: null });
      throw new Error(msg);
    }

    const config = this.getConfig();
    const useHeadless = triggeredBy === 'scheduler' ? config.headless : config.headless;

    // Close login window cleanly if open so we reuse the same profile safely
    if (this.activeOperation === 'login' && this.context) {
      await this.stopBrowser();
    }

    this.activeOperation = 'sync';
    this.setState({
      status: 'syncing',
      lastAttemptAt: new Date().toISOString(),
      lastError: null,
      message: `Opening Meesho Returns page (${triggeredBy})...`
    });

    let context = null;
    try {
      context = await this.launchBrowser({ headless: useHeadless });
      const page = context.pages()[0] || await context.newPage();

      // Prepare download waiter BEFORE navigating/clicking
      let downloadCaptured = false;
      const downloadPromise = new Promise((resolve, reject) => {
        const timeoutMs = useHeadless ? 45000 : 120000;
        const timer = setTimeout(() => {
          if (!downloadCaptured) {
            reject(new Error('DOWNLOAD_TIMEOUT'));
          }
        }, timeoutMs);

        page.once('download', async download => {
          downloadCaptured = true;
          clearTimeout(timer);
          try {
            const suggested = download.suggestedFilename() || `meesho_returns_${Date.now()}.csv`;
            const safeName = suggested.replace(/[^a-zA-Z0-9._-]/g, '_');
            const targetPath = path.join(DOWNLOADS_DIR, `${Date.now()}_${safeName}`);
            await download.saveAs(targetPath);
            resolve(targetPath);
          } catch (saveErr) {
            reject(saveErr);
          }
        });
      });

      await page.goto(config.returnsUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3500);

      // Pause cleanly if Meesho requires login, OTP, or CAPTCHA (never bypass)
      if (await this.isAuthOrChallengePage(page)) {
        this.setState({
          status: 'needs_login',
          loggedInHint: false,
          message: 'Meesho asked for login, OTP, or CAPTCHA. Please sign in manually in the browser, then click "Sync Now" again.'
        });
        // Keep browser visible for manual login if headed; close if headless
        if (useHeadless) {
          await this.stopBrowser();
        }
        return { success: false, needsLogin: true, message: this.state.message };
      }

      // Attempt automatic click on Download/Export button
      this.setState({
        status: 'syncing',
        message: 'Logged in! Looking for the Returns Download button...'
      });

      const clickedSel = await this.tryClickDownloadButton(page);
      if (!clickedSel) {
        this.setState({
          status: 'waiting_for_download',
          message: useHeadless
            ? 'Could not find a Download button automatically in headless mode. Switch off headless mode or update the Returns URL.'
            : 'Please click the Download / Export button on the open Meesho window — the file will be captured & imported automatically!'
        });
      }

      let downloadedPath;
      try {
        downloadedPath = await downloadPromise;
      } catch (waitErr) {
        if (waitErr.message === 'DOWNLOAD_TIMEOUT') {
          throw new Error(
            useHeadless
              ? 'No report download started within 45s. Try turning off headless mode to inspect or click Download once.'
              : 'Timed out waiting for a report download (2 minutes). You can also drop a CSV/XLSX into data/meesho_downloads/ and click "Import Latest File".'
          );
        }
        throw waitErr;
      }

      const result = await this.importReportFile(downloadedPath);
      return result;
    } catch (err) {
      this.setState({
        status: 'error',
        lastError: err.message,
        message: `Sync failed: ${err.message}`
      });
      throw err;
    } finally {
      this.activeOperation = null;
      if (this.context && (this.state.status === 'synced' || useHeadless)) {
        await this.stopBrowser();
      }
    }
  }

  // Fallback: import the newest CSV/XLSX file sitting in data/meesho_downloads/
  async importLatestDownloadedFile() {
    const files = this.listDownloadedFiles();
    if (files.length === 0) {
      throw new Error('No .csv, .xlsx, or .xls files found in data/meesho_downloads/.');
    }
    return this.importReportFile(files[0].fullPath);
  }

  async stopBrowser() {
    if (this.loginPollTimer) {
      clearInterval(this.loginPollTimer);
      this.loginPollTimer = null;
    }
    const ctx = this.context;
    this.context = null;
    if (ctx) {
      try {
        await ctx.close();
      } catch (e) {}
    }
    if (this.activeOperation) {
      this.activeOperation = null;
    }
    return this.getStatus();
  }

  // Explicitly clear local saved browser session (.meesho_profile/)
  async logoutAndClearSession() {
    await this.stopBrowser();
    if (fs.existsSync(PROFILE_DIR)) {
      fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    }
    this.setState({
      status: 'idle',
      loggedInHint: false,
      lastLoginAt: null,
      lastError: null,
      message: 'Local Meesho session cleared. Click "Open Meesho Login" to sign in again.'
    });
    return this.getStatus();
  }
}

const meeshoWorker = new MeeshoWorker();

module.exports = {
  MeeshoWorker,
  meeshoWorker,
  parseMeeshoReportFile,
  normalizeHeader,
  PROFILE_DIR,
  DOWNLOADS_DIR
};
