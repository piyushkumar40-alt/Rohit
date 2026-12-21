// test/test_meesho.js
// Non-destructive verification tests for Meesho local sync worker & API routes.
// Does NOT modify or clear data/flipkart_returns.db.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('../vendor/xlsx.full.min.js');
const { parseMeeshoReportFile, MeeshoWorker } = require('../src/meesho_worker');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meesho-test-'));

async function runTests() {
  console.log('--- Running Non-Destructive Meesho Sync Tests ---\n');

  // 1. CSV parsing with typical Meesho headers
  console.log('[1] Testing Meesho CSV parsing...');
  const csvPath = path.join(tmpDir, 'meesho_returns.csv');
  fs.writeFileSync(csvPath, [
    'Sub Order No,AWB Number,SKU,Product Name,Return Type,Detailed Return Reason,Return Created Date,Customer Name',
    '1234567890_1,MEESHOAWB001,KURTI-RED-M,Cotton Printed Kurti,Customer Return,Size mismatch,2026-12-20,Priya Sharma',
    '1234567890_2,MEESHOAWB002,TSHIRT-BLK-L,Men Cotton T-Shirt,RTO,Customer unavailable,2026-12-21,Aman Verma',
    '1234567890_3,,MISSING-AWB,Should Be Skipped,Customer Return,N/A,2026-12-21,Test'
  ].join('\n'), 'utf8');

  const csvRows = parseMeeshoReportFile(csvPath);
  assert.equal(csvRows.length, 2, 'Expected 2 valid rows (row without AWB skipped)');
  assert.equal(csvRows[0].tracking_id, 'MEESHOAWB001');
  assert.equal(csvRows[0].order_id, '1234567890_1');
  assert.equal(csvRows[0].sku, 'KURTI-RED-M');
  assert.equal(csvRows[0].product_name, 'Cotton Printed Kurti');
  assert.equal(csvRows[0].return_reason, 'Size mismatch');
  assert.equal(csvRows[0].return_type, 'Meesho - Customer Return');
  assert.equal(csvRows[0].raw_data._source, 'meesho');
  console.log('  OK:', csvRows.length, 'rows parsed cleanly.');

  // 2. XLSX parsing with banner row above actual header row
  console.log('[2] Testing Meesho XLSX parsing with banner row...');
  const xlsxPath = path.join(tmpDir, 'meesho_returns.xlsx');
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Meesho Supplier Panel - Returns Report Export'],
    ['Generated on: 2026-12-21'],
    ['Sub Order ID', 'Tracking No', 'Seller SKU', 'Catalog Name', 'Reason', 'Status', 'Order Date'],
    ['SUB999_1', 'AWBXLSX777', 'SKU-X-1', 'Silk Saree', 'Damaged product', 'RTO', '2026-12-19']
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Returns');
  fs.writeFileSync(xlsxPath, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

  const xlsxRows = parseMeeshoReportFile(xlsxPath);
  assert.equal(xlsxRows.length, 1);
  assert.equal(xlsxRows[0].tracking_id, 'AWBXLSX777');
  assert.equal(xlsxRows[0].sku, 'SKU-X-1');
  assert.equal(xlsxRows[0].product_name, 'Silk Saree');
  console.log('  OK: banner row skipped and XLSX parsed cleanly.');

  // 3. Import into mock DB verifies deduplication without touching real SQLite
  console.log('[3] Testing worker importReportFile() deduplication with mock DB...');
  const seen = new Set();
  const mockDb = {
    batchInsertReturns(records) {
      let inserted = 0;
      let ignored = 0;
      for (const r of records) {
        if (seen.has(r.tracking_id)) ignored++;
        else { seen.add(r.tracking_id); inserted++; }
      }
      return { totalRows: records.length, inserted, ignored };
    }
  };

  const worker = new MeeshoWorker();
  worker.attach({ db: mockDb, googleSheets: null });

  const firstImport = await worker.importReportFile(csvPath);
  assert.equal(firstImport.stats.inserted, 2);
  assert.equal(firstImport.stats.ignored, 0);

  const secondImport = await worker.importReportFile(csvPath);
  assert.equal(secondImport.stats.inserted, 0);
  assert.equal(secondImport.stats.ignored, 2);
  console.log('  OK: first import added 2, repeat import ignored 2 duplicates.');

  // 4. Config interval clamping (minimum 15 min) & cleanup
  console.log('[4] Testing config interval clamping...');
  const configFile = path.join(__dirname, '..', 'data', 'meesho_config.json');
  const hadConfig = fs.existsSync(configFile);
  const oldConfig = hadConfig ? fs.readFileSync(configFile, 'utf8') : null;
  try {
    const saved = worker.saveConfig({ intervalMinutes: 2, autoSync: false });
    assert.equal(saved.intervalMinutes, 15, 'Interval should clamp to minimum 15 minutes');
    console.log('  OK: interval clamped to 15 min.');
  } finally {
    if (hadConfig) fs.writeFileSync(configFile, oldConfig, 'utf8');
    else if (fs.existsSync(configFile)) fs.unlinkSync(configFile);
  }

  // 5. Verify HTTP API endpoints on server (non-destructive)
  console.log('[5] Testing /api/meesho/status & /api/meesho/sync guard...');
  const server = require('../src/server');
  await new Promise(resolve => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
  });

  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const statusResp = await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/api/meesho/status`, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
    }).on('error', reject);
  });
  assert.equal(statusResp.status, 200);
  assert.equal(statusResp.json.hasProfile, false);
  assert.ok(statusResp.json.config.returnsUrl.includes('meesho.com'));
  console.log('  OK: GET /api/meesho/status returned valid state.');

  const syncResp = await new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}/api/meesho/sync`, { method: 'POST' }, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(syncResp.status, 400, 'Should require manual login before syncing');
  console.log('  OK: POST /api/meesho/sync safely rejected without saved session.');

  // Also verify home page serves the new Meesho modal markup
  const homeResp = await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/`, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  assert.equal(homeResp.status, 200);
  assert.ok(homeResp.body.includes('meesho-modal'), 'Expected Meesho modal in index.html');
  assert.ok(homeResp.body.includes('btn-meesho-status'), 'Expected Meesho badge in header');
  console.log('  OK: Home page serves Meesho Sync badge and modal.');

  // Clean up test state file created by mock worker & temp dir
  const stateFile = path.join(__dirname, '..', 'data', 'meesho_state.json');
  if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log('\nALL MEESHO SYNC TESTS PASSED!');
  process.exit(0);
}

runTests().catch(err => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
