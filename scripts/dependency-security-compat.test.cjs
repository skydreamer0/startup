// Run after both canonical installs: node --test scripts/dependency-security-compat.test.cjs
// Synthetic filesystem/workbook data only; no network, database or store access.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { createWriteStream } = require('node:fs');
const { once } = require('node:events');
const { mkdtemp, mkdir, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const backend = createRequire(path.join(__dirname, '../systems/enterprise-admin/backend/package.json'));
const admin = createRequire(path.join(__dirname, '../systems/enterprise-admin/admin-ui/package.json'));
const pos = createRequire(path.join(__dirname, '../systems/enterprise-admin/pos-ui/package.json'));

test('legacy glob consumer preserves recursive, brace, dot and ignore matching', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharmacy-glob-'));
  try {
    await mkdir(path.join(dir, 'nested'));
    for (const file of ['a.csv', '.hidden.csv', 'nested/b.xlsx', 'nested/c.txt']) {
      await writeFile(path.join(dir, file), 'synthetic');
    }
    const glob = backend('glob');
    assert.deepEqual(glob.sync('**/*.{csv,xlsx}', { cwd: dir }).sort(), ['a.csv', 'nested/b.xlsx']);
    assert.deepEqual(glob.sync('**/*.csv', { cwd: dir, dot: true }).sort(), ['.hidden.csv', 'a.csv']);
    assert.deepEqual(glob.sync('**/*', { cwd: dir, nodir: true, ignore: ['nested/**'] }), ['a.csv']);
    // Verify the two consumers that actually receive the scoped override, not only npm's hoisted copy.
    const excel = createRequire(backend.resolve('exceljs'));
    const archive = createRequire(excel.resolve('archiver'));
    const zip = createRequire(archive.resolve('zip-stream'));
    for (const consumer of [archive, zip]) {
      const utils = createRequire(consumer.resolve('archiver-utils'));
      assert.equal(utils('glob/package.json').version, '14.0.6');
      const { file } = consumer('archiver-utils');
      assert.deepEqual(file.expand({ cwd: dir, dot: true, filter: 'isFile' },
        '**/*.{csv,xlsx}', '!nested/**').sort(), ['.hidden.csv', 'a.csv']);
      assert.deepEqual(file.expand({ cwd: dir, ignore: ['nested/*.txt'] },
        'nested/*'), ['nested/b.xlsx']);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('readdir-glob retains brace matching and excludes ignored/dot entries', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharmacy-readdir-'));
  try {
    await mkdir(path.join(dir, 'nested'));
    for (const file of ['a.csv', '.hidden.csv', 'nested/b.xlsx', 'nested/c.txt']) {
      await writeFile(path.join(dir, file), 'synthetic');
    }
    const files = await new Promise((resolve, reject) => {
      const found = [];
      backend('readdir-glob')(dir, { pattern: '**/*.{csv,xlsx}', nodir: true })
        .on('match', entry => found.push(entry.relative))
        .on('error', reject).on('end', () => resolve(found.sort()));
    });
    assert.deepEqual(files, ['a.csv', 'nested/b.xlsx']);
    const ignored = await new Promise((resolve, reject) => {
      const found = [];
      backend('readdir-glob')(dir, { pattern: '**/*', ignore: ['nested/**'], nodir: true })
        .on('match', entry => found.push(entry.relative))
        .on('error', reject).on('end', () => resolve(found.sort()));
    });
    assert.deepEqual(ignored, ['a.csv']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('ExcelJS streaming ZIP writer and reader retain multilingual cell values', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharmacy-excel-'));
  try {
    const ExcelJS = backend('exceljs');
    const filename = path.join(dir, 'synthetic.xlsx');
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename });
    const sheet = workbook.addWorksheet('合成資料');
    sheet.addRow(['SKU', '品名', '數量']).commit();
    sheet.addRow(['TEST-ONLY', '測試藥品', 3]).commit();
    await workbook.commit();
    const read = new ExcelJS.Workbook();
    await read.xlsx.readFile(filename);
    assert.deepEqual(read.getWorksheet('合成資料').getRow(2).values.slice(1), ['TEST-ONLY', '測試藥品', 3]);
    const actual = [];
    // Exercise ExcelJS's unzipper.Parse({ forceStream: true }) path; normal readFile uses JSZip.
    const streaming = new ExcelJS.stream.xlsx.WorkbookReader(filename, { worksheets: 'emit', sharedStrings: 'cache' });
    for await (const ws of streaming) {
      for await (const row of ws) actual.push(row.values.slice(1));
    }
    assert.deepEqual(actual, [['SKU', '品名', '數量'], ['TEST-ONLY', '測試藥品', 3]]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('ExcelJS buffer loader retains every worksheet and falsy shared-string-adjacent value', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharmacy-multisheet-'));
  try {
    const ExcelJS = backend('exceljs');
    const filename = path.join(dir, 'synthetic.xlsx');
    const rows = [
      ['合成甲', ['TEST-ONLY', '測試藥品', 3, true]],
      ['合成乙', ['TEST-ONLY', '測試藥品', 0, false]],
    ];
    const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ filename, useSharedStrings: true, useStyles: true });
    for (const [name, cells] of rows) writer.addWorksheet(name).addRow(cells).commit();
    await writer.commit();

    // Exercise the buffer loader used by ExcelService, not the asynchronous experimental multi-sheet reader.
    const actual = new ExcelJS.Workbook();
    await actual.xlsx.load(await readFile(filename));
    assert.deepEqual(actual.worksheets.map(sheet => [sheet.name, sheet.getRow(1).values.slice(1)]), rows);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('ExcelJS archive dependencies retain selected files and reject non-ZIP input', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharmacy-archive-'));
  try {
    const input = path.join(dir, 'input');
    await mkdir(input);
    const kept = 'SKU,qty\nSYNTHETIC,3\n';
    await writeFile(path.join(input, 'keep.csv'), kept);
    await writeFile(path.join(input, 'omit.txt'), 'not selected');
    const filename = path.join(dir, 'synthetic.zip');
    const excel = createRequire(backend.resolve('exceljs'));
    const archive = excel('archiver')('zip');
    const output = createWriteStream(filename);
    const written = once(output, 'close');
    archive.on('error', err => output.destroy(err));
    archive.pipe(output);
    archive.glob('**/*.csv', { cwd: input });
    await Promise.all([written, archive.finalize()]);

    const unzipper = excel('unzipper');
    const zip = await unzipper.Open.file(filename);
    assert.deepEqual(zip.files.map(file => file.path), ['keep.csv']);
    assert.equal((await zip.files[0].buffer()).toString('utf8'), kept);
    await assert.rejects(unzipper.Open.buffer(Buffer.from('synthetic not a zip archive')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('actual ESLint consumers resolve patched Minimatch constructor and globstar', () => {
  for (const req of [backend, admin]) {
    const eslint = createRequire(req.resolve('eslint/package.json'));
    const minimatch = eslint('minimatch');
    assert.equal(eslint('minimatch/package.json').version, '11.0.10');
    assert.equal(new minimatch.Minimatch('**/*.{ts,tsx}').match('src/nested/example.tsx'), true);
    assert.equal(new minimatch.Minimatch('**/*.ts').match('src/example.js'), false);
  }
});

test('Admin jsdom resolves the patched WebSocket dependency', () => {
  const jsdom = createRequire(admin.resolve('jsdom/package.json'));
  assert.equal(jsdom('ws/package.json').version, '8.23.0');
  const dom = new (admin('jsdom').JSDOM)('<main>synthetic</main>');
  try {
    assert.equal(typeof dom.window.WebSocket, 'function');
    assert.equal(dom.window.document.querySelector('main').textContent, 'synthetic');
  } finally { dom.window.close(); }
});

test('both Axios consumers resolve the reviewed follow-redirects entry point', async () => {
  for (const req of [admin, pos]) {
    const axios = createRequire(req.resolve('axios/package.json'));
    assert.equal(axios('follow-redirects/package.json').version, '1.16.2');
    const entry = await readFile(axios.resolve('follow-redirects'));
    assert.equal(createHash('sha256').update(entry).digest('hex'),
      'c93380e360cdc3e7f97771e542f99253b1527f0650bdef32180bcf012840e1ce');
  }
});
