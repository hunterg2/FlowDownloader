// Unit tests for the pure helpers in flow-bulk-downloader.user.js.
// Run:  node test/parse.test.cjs   (or: npm test)
// Fixtures mirror the response shapes documented by the open-source Flow clients
// (flowkit flow_batch.py, gflow-cli spikes, flow-google-api-kit PROTOCOL.md).

const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.join(__dirname, '..', 'flow-bulk-downloader.user.js'));

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('ok  -', name); }
  catch (e) { console.log('FAIL-', name); console.log('     ', e && e.stack || e); process.exitCode = 1; }
}

const U = (n) => `${String(n).padStart(8, '0')}-1111-4222-8333-444455556666`;
const SEC_A = 1759000000; // 2025-09-27T..Z
const SEC_B = 1759600000; // 2025-10-04T..Z

// --- Shape A: asset entry (flowkit) -----------------------------------------
const assetEntryImage = [U(1), U(99), null, ['Sunset over harbor', [SEC_A, 123456789], false, null, U(10), U(20), true], U(7)];
const assetEntryVideo = [U(2), U(99), null, ['Drone shot', [SEC_B, 5], true, null, U(11), U(21), true], U(7)];
const assetEntryUpload = [U(3), U(99), null, ['my-upload.png', [SEC_B, 0], false, null, U(13), null, true], U(7)];

// --- Shape B: generation record (gflow / api-kit) ----------------------------
function detailsWith(extra) {
  const d = new Array(14).fill(null);
  d[5] = 'https://lh3.googleusercontent.com/asb/TOKEN123=s256';
  d[8] = [3];
  d[10] = 'https://lh3.googleusercontent.com/asb/TOKEN123';
  d[13] = 2410295;
  Object.assign(d, extra || {});
  return d;
}
const recordVideo = [U(21), U(7), U(11), null, null, detailsWith(), null,
  [[null, null, null, null, null, null, null, null, 'https://flow-content.google/video/' + U(21) + '?Expires=1&KeyName=k&Signature=s', null, null, null, 'abra_r2v_8s']]];
const recordImage = [U(20), U(7), U(10), null, null, detailsWith({ 5: 'https://flow-content.google/image/' + U(10) + '?Expires=1&Signature=s', 6: [null, [['NARWHAL']]] }), null];
const recordImageUndatedEntry = [U(30), U(7), U(12), null, null, detailsWith({ 2: [1760000000, 0] }), null];

const listingPayload = [[assetEntryImage, assetEntryVideo, assetEntryUpload], [recordVideo, recordImage, recordImageUndatedEntry], 'opaque-token'];

function envelope(frames) {
  let out = ")]}'\n\n";
  for (const [rpcid, payload, err] of frames) {
    const entry = err ? ['wrb.fr', rpcid, null, null, null, err, 'generic'] : ['wrb.fr', rpcid, JSON.stringify(payload), null, null, null, 'generic'];
    const json = JSON.stringify([entry]);
    out += `${json.length + 1}\n${json}\n`;
  }
  const tail = JSON.stringify([['di', 42], ['af.httprm', 42, '-123456789', 7]]);
  out += `${tail.length + 1}\n${tail}\n`;
  return out;
}

test('parseBatchResponse decodes sentinel + length-prefixed chunks', () => {
  const frames = H.parseBatchResponse(envelope([['Zzl0ze', listingPayload]]));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].rpcid, 'Zzl0ze');
  assert.deepEqual(frames[0].payload[2], 'opaque-token');
  assert.equal(frames[0].error, null);
});

test('parseBatchResponse surfaces error frames and keeps going', () => {
  const frames = H.parseBatchResponse(envelope([['as29s', null, [5, 'NOT_FOUND']], ['Zzl0ze', [[assetEntryImage]]]]));
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0].error, [5, 'NOT_FOUND']);
  assert.equal(frames[1].payload[0][0][0], U(1));
});

test('parseBatchResponse tolerates strings containing brackets and escaped quotes', () => {
  const payload = [['title with ] and [ and \\" quote', [SEC_A, 0]]];
  const frames = H.parseBatchResponse(envelope([['Zzl0ze', payload]]));
  assert.equal(frames[0].payload[0][0], 'title with ] and [ and \\" quote');
});

test('tsPairMs / epochMs handle s, ms, us, ns', () => {
  assert.equal(H.tsPairMs([SEC_A, 500000000]), SEC_A * 1000 + 500);
  assert.equal(H.tsPairMs([SEC_A]), SEC_A * 1000);
  assert.equal(H.epochMs(SEC_A * 1000), SEC_A * 1000);
  assert.equal(H.epochMs(SEC_A * 1e6), SEC_A * 1000);
  assert.equal(H.epochMs(SEC_A * 1e9), SEC_A * 1000);
  assert.equal(H.epochMs(2410295), null, 'a byte size is not a timestamp');
  assert.equal(H.tsPairMs([SEC_A, 1e9]), null, 'nanos must be < 1e9');
});

test('readAssetEntry reads title, time, trash flag and media id', () => {
  const a = H.readAssetEntry(assetEntryImage);
  assert.equal(a.mediaId, U(10));
  assert.equal(a.title, 'Sunset over harbor');
  assert.equal(a.kind, null, 'the record gives the kind');
  assert.equal(a.trashed, false);
  assert.equal(a.createdMs, SEC_A * 1000 + 123);
  assert.equal(a.projectId, U(7));
  assert.equal(H.readAssetEntry(assetEntryVideo).trashed, true, 'd[2] true is the Trash flag (live 2026-11), not "is video"');
  assert.equal(H.readAssetEntry(recordVideo), null, 'a record is not an asset entry');
});

test('readRecord reads kind, size, status, model and signed URLs', () => {
  const v = H.readRecord(recordVideo);
  assert.deepEqual([v.mediaId, v.altId], [U(21), U(11)], 'raw slots: id0 first, id2 as alternative');
  assert.equal(v.kind, 'video');
  assert.equal(v.sizeBytes, 2410295);
  assert.equal(v.status, 3);
  assert.equal(v.model, 'abra_r2v_8s');
  assert.ok(v.urls.content[0].includes('/video/'));
  assert.equal(v.urls.poster.length, 2);
  const i = H.readRecord(recordImage);
  assert.equal(i.kind, 'image');
  assert.equal(i.model, 'NARWHAL');
  assert.ok(i.urls.content[0].includes('/image/'));
  assert.equal(H.readRecord(assetEntryImage), null, 'an asset entry is not a record');
});

test('extractItems merges entries and records by media id and flags uploads', () => {
  const { items, stats } = H.extractItems(listingPayload);
  assert.equal(stats.assetEntries, 3);
  assert.equal(stats.records, 3);
  assert.equal(items.length, 4);
  const img = items.find((i) => i.mediaId === U(10));
  assert.equal(img.title, 'Sunset over harbor');
  assert.equal(img.kind, 'image');
  assert.equal(img.createdMs, SEC_A * 1000 + 123, 'entry timestamp wins');
  assert.equal(img.createdSource, 'entry');
  assert.equal(img.sizeBytes, 2410295, 'record fields merged in');
  assert.equal(img.model, 'NARWHAL');
  assert.equal(img.hasRecord, true);
  const upload = items.find((i) => i.mediaId === U(13));
  assert.equal(upload.hasRecord, false, 'entry without a generation record looks like an upload');
  const undated = items.find((i) => i.mediaId === U(12));
  assert.equal(undated.createdSource, 'guess');
  assert.equal(undated.createdMs, 1760000000 * 1000);
  assert.equal(stats.recordIdSlot, 2, 'older layout: records link through id2');
  assert.equal(undated.inGrid, false, 'a record with no grid entry is flagged');
  assert.equal(img.inGrid, true);
});

// Layout seen on live flow.google.com (2026-10-23): entries carry no image/video flag, the
// record's FIRST id is the media id (= entry d[4], accepted by as29s) and its third id equals
// the entry's own id. Extra records without an entry are reference images, not grid results.
test('extractItems handles the live 2026-10 layout without duplicating items', () => {
  const SEC = 1787767332; // 2026-08-26
  const entry = (asset, media, op, title, flag = null) => [asset, null, null, [title, [SEC, 181952000], flag, null, media, op, [SEC + 20, 0]], U(7)];
  const rec = (media, asset, dims) => [media, U(7), asset, null, null,
    [[SEC, 0], null, null, null, null, 'https://lh3.googleusercontent.com/asb/T' + media.slice(0, 4), [null, null, [['x', null, [[1]]]], [], 1], null, null, 1, 'https://lh3.googleusercontent.com/asb/T', null, null, 974606],
    [[null, 904663, null, null, null, null, null, 'x', 29, '', null, asset, null, 'https://lh3.googleusercontent.com/asb/T', 3], null, dims, null, null, ['https://lh3.googleusercontent.com/asb/T']]];
  const payload = [null,
    [entry(U(101), U(201), U(301), 'A cozy kitchen'), entry(U(102), U(202), U(302), 'A harbor', true), entry(U(104), U(204), U(304), 'A clip')],
    [rec(U(201), U(101), [1376, 768]), rec(U(202), U(102), [1376, 768]), rec(U(203), U(101), [896, 1200]),
      rec(U(204), U(104), null).concat([['https://lh3.googleusercontent.com/asb/V']])],
    [[U(400), 1, 'library item', [U(401), 'x'.repeat(40), U(402), null, null, [[1757385964, 0]]]]],
    null, null, null, [null, null, [[null, 3, 2, null, 'x']]]];
  const { items, stats } = H.extractItems(payload);
  assert.equal(stats.recordIdSlot, 0);
  assert.equal(items.length, 4, 'two grid pictures + one video + one reference image, no duplicates');
  const a = items.find((i) => i.mediaId === U(201));
  assert.equal(a.title, 'A cozy kitchen');
  assert.equal(a.kind, 'image', 'kind comes from the record when the entry has no flag');
  assert.equal(a.createdMs, SEC * 1000 + 181);
  assert.equal(a.inGrid, true);
  assert.equal(a.hasRecord, true);
  assert.equal(items.find((i) => i.mediaId === U(202)).kind, 'image', 'a true entry flag does not make a picture a video');
  assert.equal(items.find((i) => i.mediaId === U(202)).trashed, true, 'it means the picture is in the Trash');
  assert.equal(stats.trashed, 1);
  assert.equal(items.find((i) => i.mediaId === U(204)).kind, 'video');
  const ref = items.find((i) => i.mediaId === U(203));
  assert.equal(ref.inGrid, false);
  assert.equal(stats.notInGrid, 1);
});

// Live 2026-11: details[6][3][0] lists what a picture was made from as [null, type, mediaId]
// (1 = ingredient, 2 = edited from, null = upscaled copy of); entry d[2] true = in the Trash.
test('extractItems sorts items with no grid entry into upscale copies, edit versions, references and deleted', () => {
  const SEC = 1787767332;
  const entry = (media, title, trash = null) => [U(900 + parseInt(media, 10) % 100), null, null, [title, [SEC, 0], trash, null, media, null, [SEC + 20, 0]], U(7)];
  const rec = (media, prompt, inputs) => [media, U(7), U(800 + parseInt(media, 10) % 100), null, null,
    [[SEC, 0], null, null, null, null, 'https://lh3.googleusercontent.com/asb/T', [null, null, prompt, [inputs.map(([t, id]) => [null, t, id])], 1], null, null, 1, 'https://lh3.googleusercontent.com/asb/T', null, null, 974606]];
  const payload = [null,
    [entry(U(1), 'edited picture'), entry(U(2), 'plain picture'), entry(U(3), 'binned edit', true)],
    [rec(U(1), 'make it blue', [[2, U(11)], [1, U(12)]]), rec(U(2), 'a cat', []), rec(U(3), 'make it red', [[2, U(13)]]),
      rec(U(11), 'first try', [[2, U(14)]]), rec(U(14), 'very first try', []), // a two-step edit chain under picture 1
      rec(U(12), null, []), // used as an ingredient
      rec(U(13), 'old', []), // earlier version of a picture now in the Trash
      rec(U(15), null, [[null, U(2)]]), // Flow's stored upscale of picture 2
      rec(U(16), 'gone', [])]]; // nothing points to it
  const { items, stats } = H.extractItems(payload);
  const by = (n) => items.find((i) => i.mediaId === U(n));
  assert.equal(by(11).hidden, 'edit');
  assert.equal(by(14).hidden, 'edit', 'follows the chain to the picture in the grid');
  assert.equal(by(12).hidden, 'reference');
  assert.equal(by(15).hidden, 'upscale');
  assert.equal(by(16).hidden, 'other');
  assert.equal(by(13).hidden, 'edit');
  assert.equal(by(13).trashed, true, 'an earlier version of a binned picture is binned too');
  assert.equal(by(3).trashed, true);
  assert.equal(by(1).hidden, undefined);
  assert.deepEqual(stats.hidden, { edit: 3, reference: 1, upscale: 1, other: 1 });
  assert.equal(H.offGrid(by(3)), true, 'a binned picture is not drawn in the grid');
  assert.equal(H.gridRanks(items, U(7)).has(U(3)), false);

  const base = { images: true, videos: true, includeUndated: true, skipDone: false, quality: 'original', videoQuality: 'original' };
  const kept = (extra) => H.filterItems(items, Object.assign({}, base, extra)).keep.map((i) => i.mediaId).sort();
  assert.deepEqual(kept({}), [U(1), U(2)]);
  assert.deepEqual(kept({ includeEditVersions: true }), [U(1), U(11), U(14), U(2)].sort());
  assert.deepEqual(kept({ includeReferences: true }), [U(1), U(12), U(2)].sort());
  assert.deepEqual(kept({ includeTrash: true }), [U(1), U(13), U(16), U(2), U(3)].sort());
  const f = H.filterItems(items, base);
  assert.deepEqual([f.skippedEdits, f.skippedRefs, f.skippedTrash, f.skippedCopies], [2, 1, 3, 1]);
  assert.equal(H.filterItems(items, Object.assign({}, base, { includeEditVersions: true, includeReferences: true, includeTrash: true })).keep.some((i) => i.mediaId === U(15)), false, 'stored upscale copies never come down as files of their own');
});

// 0.3.22: the full prompt (details[6][2]) is kept beside Flow's short title.
const LONG_PROMPT = 'Photo of a woman posing in heavy rain at night, neon reflections on wet asphalt,\nshot on 35mm, shallow depth of field, "candid" mood';
test('readRecord and extractItems keep the full prompt, not just the short title', () => {
  const SEC = 1787767332;
  const entry = [U(901), null, null, ['Woman posing in heavy rain', [SEC, 0], null, null, U(1), null, [SEC + 20, 0]], U(7)];
  const rec = [U(1), U(7), U(901), null, null,
    [[SEC, 0], null, null, null, null, 'https://lh3.googleusercontent.com/asb/T', [null, null, LONG_PROMPT, [[[null, 1, U(2)]]], 1], null, null, 1, 'https://lh3.googleusercontent.com/asb/T', null, null, 753097]];
  assert.equal(H.readRecord(rec).prompt, LONG_PROMPT);
  const { items } = H.extractItems([null, [entry], [rec]]);
  const it = items.find((i) => i.mediaId === U(1));
  assert.equal(it.title, 'Woman posing in heavy rain', 'the title stays Flow\'s short one');
  assert.equal(it.prompt, LONG_PROMPT);
  assert.equal(it.hasPrompt, true);
  assert.deepEqual(it.inputs, [{ type: 1, mediaId: U(2) }]);
  const upload = H.extractItems(listingPayload).items.find((i) => i.mediaId === U(13));
  assert.equal(upload.prompt, '', 'an upload has no generation record, so no prompt');
  assert.equal(H.extractItems(listingPayload).items.find((i) => i.mediaId === U(10)).prompt, '', 'a record with no prompt slot');
});

test('promptText reads a plain or nested prompt and leaves out ids, links and model keys', () => {
  assert.equal(H.promptText('  a cat on a sofa  '), 'a cat on a sofa');
  assert.equal(H.promptText([['x', null, [[1]]]]), 'x', 'the nested shape of the 2026-10 listing');
  assert.equal(H.promptText([['a red fox', null, [[1]]], [U(5), 'https://flow-content.google/image/a', 'NARWHAL', 'in the snow']]), 'a red fox in the snow');
  assert.equal(H.promptText(null), '');
  assert.equal(H.promptText(42), '');
  assert.equal(H.promptText([]), '');
});

test('sidecars carry the full prompt and the title; the .txt puts the prompt last as a block', () => {
  const item = { mediaId: U(1), projectId: U(7), title: 'Woman posing in heavy rain', prompt: LONG_PROMPT, createdMs: Date.UTC(2026, 9, 26, 9, 23, 11), kind: 'image', model: 'NARWHAL', hasPrompt: true,
    urls: { content: ['https://flow-content.google/image/x?Signature=SECRET'], poster: [], other: [] } };
  const o = { projectTitle: 'LUNA 2', qualityLabel: '2K Upscaled', file: 'Ariadne/Upscaled2K/f.jpg', savedAt: '2026-11-28T00:00:00.000Z', version: '0.3.22' };
  const txt = H.formatSidecarText(item, o);
  const lines = txt.split('\r\n');
  assert.equal(lines[0], 'Title: Woman posing in heavy rain');
  assert.ok(lines.includes('Quality: 2K Upscaled') && lines.includes('File: Ariadne/Upscaled2K/f.jpg') && lines.includes('Project: LUNA 2 (' + U(7) + ')'));
  assert.ok(txt.endsWith('Prompt:\r\n' + LONG_PROMPT.replace('\n', '\r\n') + '\r\n'), txt);
  assert.ok(!/\r(?!\n)|[^\r]\n/.test(txt), 'every line ends in CRLF, the prompt\'s own lines too');
  assert.match(H.formatSidecarText({ ...item, prompt: '' }, o), /\r\nPrompt: \(none: .*\)\r\n$/);
  const j = JSON.parse(H.formatSidecarJson(item, o));
  assert.equal(j.item.prompt, LONG_PROMPT);
  assert.equal(j.item.title, 'Woman posing in heavy rain');
  assert.equal(j.item.urls, undefined, 'no signed links in the sidecar');
  assert.ok(!JSON.stringify(j).includes('SECRET'));
  assert.deepEqual([j.projectTitle, j.quality, j.file, j.exporter], ['LUNA 2', '2K Upscaled', 'Ariadne/Upscaled2K/f.jpg', 'Flow Bulk Downloader 0.3.22']);
  assert.equal(item.urls.content.length, 1, 'the item itself is left alone');
});

test('file names keep the short title, never the long prompt', () => {
  const item = { createdMs: Date.UTC(2026, 9, 26), title: 'Woman posing in heavy rain', prompt: LONG_PROMPT, mediaId: U(1) };
  const name = H.buildFileName(item, 'jpg', 'date-title-id', '2K Upscaled');
  assert.ok(name.includes(' - Woman posing in heavy rain - 00000001 [2K Upscaled].jpg'), name);
  assert.ok(!name.includes('neon'), name);
});

test('Prompt contains matches the prompt or the title, and but not excludes on either', () => {
  const P = U(7), base = { images: true, videos: false, quality: 'original', includeUndated: true, skipDone: false, fromLastSaved: false, keywordInclude: '', keywordExclude: '', modelFilter: '' };
  const items = [
    { mediaId: 'a', projectId: P, kind: 'image', inGrid: true, title: 'Woman posing in heavy rain', prompt: 'neon reflections, 35mm', createdMs: 1, urls: { content: [], poster: [], other: [] } },
    { mediaId: 'b', projectId: P, kind: 'image', inGrid: true, title: 'Sunny beach', prompt: '', createdMs: 2, urls: { content: [], poster: [], other: [] } },
  ];
  const kept = (extra) => H.filterItems(items, { ...base, ...extra }, { done: {}, spots: null }).keep.map((i) => i.mediaId);
  assert.deepEqual(kept({ keywordInclude: 'neon' }), ['a'], 'a word only in the prompt');
  assert.deepEqual(kept({ keywordInclude: 'beach' }), ['b'], 'a word only in the title');
  assert.deepEqual(kept({ keywordExclude: '35mm' }), ['b']);
  assert.deepEqual(kept({ keywordInclude: '/^neon/' }), ['a'], 'an anchored regex is tried on the prompt and the title on their own');
  assert.equal(H.matchesKeywords('A Dog', H.compileTerms('dog'), []), true, 'a single string still works');
});

test('manifest rows: no prompts in storage, filled in for exports from the scanned items', () => {
  const rows = [{ mediaId: 'a', title: 't', prompt: 'long prompt a' }, { mediaId: 'b', title: 'u', prompt: '' }, { mediaId: 'c', title: 'v' }];
  const stored = H.withoutPrompts(rows);
  assert.ok(stored.every((r) => !('prompt' in r)));
  assert.equal(rows[0].prompt, 'long prompt a', 'the run\'s own rows keep it for the per-run CSV');
  const out = H.withPrompts(stored, [{ mediaId: 'a', prompt: 'long prompt a' }, { mediaId: 'c', prompt: 'prompt c' }, { mediaId: 'b', prompt: '' }]);
  assert.deepEqual(out.map((r) => r.prompt), ['long prompt a', undefined, 'prompt c']);
  assert.deepEqual(H.withPrompts(stored, null), stored);
  const csv = H.toCsv([{ title: 't', prompt: 'line1\nline2, "q"' }], ['title', 'prompt']);
  assert.equal(csv, 'title,prompt\r\nt,"line1\nline2, ""q"""\r\n');
});

// 0.3.22: 569 pictures and sidecars landed loose in Downloads with "Save with: Tampermonkey". The
// sidecars' file field held the bare name, which only the plain-download fallback returns.
test('tampermonkeyIssue: Native or Disabled download mode stops a run that wants folders before it starts', () => {
  const tm = { downloadMode: 'tampermonkey', subfolder: 'Ariadne', folderBySize: true, folderByProject: false, folderByMonth: false };
  assert.match(H.tampermonkeyIssue(tm, { downloadMode: 'native' }), /Native, which can't make folders.*Download Mode: Browser API/);
  assert.match(H.tampermonkeyIssue(tm, { downloadMode: 'disabled' }), /Disabled/);
  assert.equal(H.tampermonkeyIssue(tm, { downloadMode: 'browser' }), null);
  assert.equal(H.tampermonkeyIssue(tm, {}), null, 'an older Tampermonkey that does not say');
  assert.equal(H.tampermonkeyIssue(tm, null), null);
  assert.equal(H.tampermonkeyIssue({ ...tm, downloadMode: 'browser' }, { downloadMode: 'disabled' }), null, 'browser downloads do not use Tampermonkey');
  assert.equal(H.tampermonkeyIssue({ ...tm, subfolder: '', folderBySize: false }, { downloadMode: 'native' }), null, 'native mode is fine with no folders');
  assert.match(H.tampermonkeyIssue({ ...tm, subfolder: '', folderBySize: false }, { downloadMode: 'disabled' }), /Disabled/);
});

test('looseSaveNote: a setting error stops at once, a plain failure after three in a row', () => {
  const f = 'x.jpg';
  for (const code of ['not_enabled', 'not_whitelisted', 'not_permitted', 'not_supported', 'unavailable']) {
    const n = H.looseSaveNote({ code, message: 'GM_download: ' + code }, f, 1);
    assert.equal(n.stop, true, code);
    assert.ok(n.text.includes(`(${code})`) && n.text.includes('x.jpg was saved straight into Downloads with no folders') && n.text.includes('Browser API'), n.text);
  }
  assert.equal(H.looseSaveNote({ code: 'not_succeeded', message: 'GM_download: not_succeeded' }, f, 1).stop, false);
  assert.equal(H.looseSaveNote({ code: 'timeout', message: 'GM_download timeout' }, f, 2).stop, false);
  assert.equal(H.looseSaveNote({ code: 'not_succeeded', message: 'm' }, f, 3).stop, true);
  assert.match(H.looseSaveNote({ code: '', message: 'GM_download: odd' }, f, 1).text, /download failed \(GM_download: odd\)/);
});

test('guessCreatedMs prefers [sec,nanos] pairs and ignores pre-2025 noise and byte sizes', () => {
  assert.equal(H.guessCreatedMs([2410295, [1700000000, 0], [1761000000, 10], 1762000000000]), 1761000000 * 1000);
  assert.equal(H.guessCreatedMs([2410295, 3, 'abra_r2v_8s']), null);
  assert.equal(H.guessCreatedMs(['2025-10-01T12:00:00Z']), Date.parse('2025-10-01T12:00:00Z'));
});

test('pickContentUrl prefers the right path per kind and never returns the thumbnail for a video', () => {
  const urls = ['https://flow-content.google/image/thumb?x', 'https://flow-content.google/video/wf?x'];
  assert.equal(H.pickContentUrl(urls, 'video'), urls[1]);
  assert.equal(H.pickContentUrl(urls, 'image'), urls[0]);
  assert.equal(H.pickContentUrl(['https://flow-content.google/image/a'], 'video'), null);
  assert.equal(H.pickContentUrl([], 'image'), null);
});

test('buildFileName supports both patterns, tags and is filesystem-safe', () => {
  const item = { createdMs: Date.UTC(2025, 9, 4, 15, 30, 0), title: 'A/B: "quoted" <title>?', mediaId: U(10) };
  const a = H.buildFileName(item, 'jpg', 'date-title-id', '');
  assert.ok(!/[\\/:*?"<>|]/.test(a), a);
  assert.ok(a.endsWith(' - 00000010.jpg'), a);
  assert.ok(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2} - A B quoted title/.test(a), a);
  const b = H.buildFileName(item, 'jpg', 'title-date-id', '2K Upscaled');
  assert.ok(/^A B quoted title - \d{4}-\d{2}-\d{2}_/.test(b), b);
  assert.ok(b.endsWith(' - 00000010 [2K Upscaled].jpg'), b);
  const c = H.buildFileName({ createdMs: null, title: '', mediaId: U(10) }, 'png', 'date-title-id', '');
  assert.equal(c, 'nodate - 00000010.png');
});

test('buildRelPath builds project/month folders only when asked', () => {
  const item = { createdMs: Date.UTC(2025, 9, 4), projectId: U(7) };
  assert.equal(H.buildRelPath(item, 'f.jpg', { subfolder: 'Flow Export', folderByProject: true, folderByMonth: true, projectTitle: 'My/Proj: One' }), 'Flow Export/My Proj One/2025-10/f.jpg');
  assert.equal(H.buildRelPath(item, 'f.jpg', { subfolder: 'Flow Export', folderByProject: false, folderByMonth: false }), 'Flow Export/f.jpg');
  assert.equal(H.buildRelPath(item, 'f.jpg', { subfolder: '', folderByProject: true, folderByMonth: false, projectTitle: '' }), '00000007/f.jpg');
  assert.equal(H.buildRelPath({ createdMs: null }, 'f.jpg', { subfolder: 'X', folderByMonth: true }), 'X/undated/f.jpg');
});

test('buildRelPath puts the size folder first when asked: Upscaled<size>, Original1K, Original for clips', () => {
  const item = { createdMs: Date.UTC(2025, 9, 4), projectId: U(7), kind: 'image' };
  assert.equal(H.buildRelPath(item, 'f.jpg', { subfolder: 'Flow', folderBySize: true, upscaled: true, sizeLabel: '2K' }), 'Flow/Upscaled2K/f.jpg');
  assert.equal(H.buildRelPath(item, 'f.jpg', { subfolder: 'Flow', folderBySize: true, upscaled: false }), 'Flow/Original1K/f.jpg');
  assert.equal(H.buildRelPath(item, 'f.jpg', { subfolder: 'Flow', folderBySize: true, upscaled: true, sizeLabel: '2K', folderByProject: true, folderByMonth: true, projectTitle: 'Luna' }), 'Flow/Upscaled2K/Luna/2025-10/f.jpg');
  assert.equal(H.buildRelPath({ ...item, kind: 'video' }, 'f.mp4', { subfolder: 'Flow', folderBySize: true, upscaled: true, sizeLabel: '1080p' }), 'Flow/Upscaled1080p/f.mp4');
  assert.equal(H.buildRelPath({ ...item, kind: 'video' }, 'f.mp4', { subfolder: 'Flow', folderBySize: true, upscaled: false }), 'Flow/Original/f.mp4');
  assert.equal(H.buildRelPath(item, 'f.jpg', { subfolder: 'Flow', folderBySize: false, upscaled: true, sizeLabel: '2K' }), 'Flow/f.jpg');
});

test('keyword filters: comma-separated terms, exclusions and /regex/ terms', () => {
  const inc = H.compileTerms('cat, dog');
  const exc = H.compileTerms('draft');
  assert.equal(H.matchesKeywords('A Dog on a beach', inc, exc), true);
  assert.equal(H.matchesKeywords('A cat draft', inc, exc), false);
  assert.equal(H.matchesKeywords('Sunset', inc, exc), false);
  assert.equal(H.matchesKeywords('anything', [], []), true);
  const re = H.compileTerms('/^sun/');
  assert.equal(H.matchesKeywords('Sunset', re, []), true);
  assert.equal(H.matchesKeywords('a sunset', re, []), false);
  assert.equal(H.compileTerms('').length, 0);
});

test('detectModel finds Flow model keys and ignores other strings', () => {
  assert.equal(H.detectModel(['x', ['abra_r2v_8s']]), 'abra_r2v_8s');
  assert.equal(H.detectModel([['GEM_PIX_2']]), 'GEM_PIX_2');
  assert.equal(H.detectModel(['https://flow-content.google/image/a', 'Sunset over harbor', 3]), null);
});

test('toCsv escapes quotes, commas and newlines and keeps column order', () => {
  const csv = H.toCsv([{ a: 'x,y', b: 'he said "hi"', c: 'line1\nline2', d: null }], ['a', 'b', 'c', 'd']);
  assert.equal(csv, 'a,b,c,d\r\n"x,y","he said ""hi""","line1\nline2",\r\n');
  assert.equal(H.csvEscape(42), '42');
});

test('countSince counts timestamps in a window', () => {
  const now = 1_800_000_000_000;
  assert.equal(H.countSince([now - 1000, now - 90_000_000, now - 5], now - 86_400_000), 2);
  assert.equal(H.countSince([], 0), 0);
});

test('inferLearned proposes RPC ids and menu labels from observed traffic and clicks', () => {
  const net = [
    { rpcid: 'AAA111', items: 50, size: 1e6 }, { rpcid: 'AAA111', items: 48, size: 9e5 },
    { rpcid: 'BBB222', items: 1, hasContent: true, size: 3000 },
    { rpcid: 'CCC333', hasBig: true, size: 200000 },
    { rpcid: 'DDD444', numbersOnly: true, size: 10 },
  ];
  const clicks = [
    { kind: 'button', inTile: true, ariaLabel: 'More options', text: '⋮', visibleBefore: [], visibleAfter: ['Download ▸', 'Delete'] },
    { kind: 'menuitem', text: 'Download ▸', visibleBefore: ['Download ▸', 'Delete'], visibleAfter: ['Download ▸', 'Delete', '1K Original', '2K Upscaled', '4K Upscaled'] },
    { kind: 'menuitem', text: '4K Upscaled', visibleBefore: ['Download ▸', 'Delete', '1K Original', '2K Upscaled', '4K Upscaled'], visibleAfter: [] },
  ];
  const l = H.inferLearned(net, clicks);
  assert.equal(l.rpcListing, 'AAA111');
  assert.equal(l.rpcMedia, 'BBB222');
  assert.deepEqual(l.rpcUpscaleIds, ['CCC333']);
  assert.equal(l.rpcCredits, 'DDD444');
  assert.equal(l.downloadLabel, 'Download');
  assert.equal(l.imageUpscale, '4K');
  assert.equal(l.upscaleLabel, 'Upscaled');
  assert.equal(l.optionsLabel, 'More options');
  assert.deepEqual(H.inferLearned([], []), {});
});

test('extFromMime and sniffExt agree on common types', () => {
  assert.equal(H.extFromMime('image/jpeg; charset=binary', 'image'), 'jpg');
  assert.equal(H.extFromMime('video/mp4', 'video'), 'mp4');
  assert.equal(H.extFromMime('application/octet-stream', 'video'), 'mp4');
  assert.equal(H.extFromMime('', 'image'), 'jpg');
  assert.equal(H.sniffExt(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'jpg');
  assert.equal(H.sniffExt(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])), 'mp4');
  assert.equal(H.sniffExt(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'webp');
});

test('redact strips signatures and ids from URLs', () => {
  const r = H.redact(['https://flow-content.google/video/' + U(21) + '?Expires=1&Signature=SECRET', 'https://lh3.googleusercontent.com/asb/TOKEN123=s256']);
  assert.ok(!JSON.stringify(r).includes('SECRET'));
  assert.ok(!JSON.stringify(r).includes('TOKEN123'));
  assert.ok(!JSON.stringify(r).includes(U(21)));
});

test('a multi-megabyte listing parses in reasonable time', () => {
  const big = [];
  for (let i = 0; i < 4000; i++) {
    big.push([U(1000 + i), U(99), null, [`Prompt number ${i} with some descriptive text`, [SEC_A + i, 0], i % 3 === 0, null, U(5000 + i), U(9000 + i), true], U(7)]);
    big.push([U(9000 + i), U(7), U(5000 + i), null, null, detailsWith({ 5: 'https://flow-content.google/image/' + U(5000 + i) + '?Expires=1&Signature=' + 'x'.repeat(300) }), null]);
  }
  const text = envelope([['Zzl0ze', [big]]]);
  const t0 = Date.now();
  const frames = H.parseBatchResponse(text);
  const { items } = H.extractItems(frames[0].payload);
  const dt = Date.now() - t0;
  assert.equal(items.length, 4000);
  console.log(`      (${(text.length / 1048576).toFixed(1)} MB parsed + extracted in ${dt} ms)`);
  assert.ok(dt < 15000, `too slow: ${dt} ms`);
});


test('gridRanks orders the open project grid items newest first by the grid timestamp', () => {
  const items = [
    { mediaId: 'a', projectId: 'P', inGrid: true, gridMs: 100, createdMs: 900 },
    { mediaId: 'b', projectId: 'P', inGrid: true, gridMs: 300, createdMs: 100 },
    { mediaId: 'c', projectId: 'P', inGrid: false, gridMs: 500 },
    { mediaId: 'd', projectId: 'Q', inGrid: true, gridMs: 400 },
    { mediaId: 'e', projectId: 'P', inGrid: true, createdMs: 200 },
  ];
  const r = H.gridRanks(items, 'p');
  assert.deepEqual([...r.entries()], [['b', 0], ['e', 1], ['a', 2]]);
});

test('extractItems keeps the grid timestamp from asset entries', () => {
  const SEC = 1787767332;
  const payload = [null, [[U(1), null, null, ['t', [SEC, 0], null, null, U(2), U(3), [SEC + 50, 5000000]], U(7)]]];
  const { items } = H.extractItems(payload);
  assert.equal(items[0].gridMs, (SEC + 50) * 1000 + 5);
});

test('run estimate, duration text and match description', () => {
  const st = { quality: 'upscaled', imageUpscale: '2K', upscalePauseMinSec: 6, upscalePauseMaxSec: 10, delayMs: 1000 };
  const items = [{ kind: 'image' }, { kind: 'image' }, { kind: 'video' }];
  assert.equal(H.estimateRunMs(items, st, 10000), 2 * (10000 + 3000 + 8000 + 1000) + 2500); // the pause counts at its middle, 8 s
  assert.equal(H.fmtDuration(20000), 'under a minute');
  assert.equal(H.fmtDuration(47 * 60000), '47 min');
  assert.equal(H.fmtDuration(125 * 60000), '2 h 5 min');
  assert.equal(H.describeMatches(items, st), '2 pictures would be upscaled to 2K, 1 video saved at original quality');
  assert.equal(H.describeMatches([{ kind: 'image' }], { quality: 'original' }), '1 picture would be downloaded');
  assert.equal(H.describeMatches([], st), 'Nothing matches');
});

test('the pause after each upscale is random between Pause between\'s two numbers', () => {
  const st = { upscalePauseMinSec: 3, upscalePauseMaxSec: 5 };
  assert.equal(H.upscalePauseMs(st, () => 0), 3000);
  assert.equal(H.upscalePauseMs(st, () => 0.5), 4000);
  assert.equal(H.upscalePauseMs(st, () => 0.9999), 5000);
  for (let k = 0; k < 200; k++) { const ms = H.upscalePauseMs(st); assert.ok(ms >= 3000 && ms <= 5000, String(ms)); }
  assert.equal(H.upscalePauseText(st), '3–5 s');
  assert.equal(H.upscalePauseText({ upscalePauseMinSec: 4, upscalePauseMaxSec: 4 }), '4 s');
  assert.equal(H.upscalePauseMs({ upscalePauseMinSec: 6, upscalePauseMaxSec: 2 }, () => 0.7), 6000); // a max below the min means the min
  assert.equal(H.upscalePauseMs({}, () => 0.5), 0);
});

test('run plan counts against the upscale limits', () => {
  const st = { quality: 'upscaled', imageUpscale: '2K', upscalePauseMinSec: 0, upscalePauseMaxSec: 0, delayMs: 0, onLimit: 'stop' };
  const per = 12000 + 3000; // default 12 s upscale + 3 s overhead
  const pics = Array.from({ length: 10 }, () => ({ kind: 'image' }));
  const now = Date.UTC(2026, 9, 28, 12);
  // no limit known: everything fits
  let p = H.planRun(pics, st, { now, perDay: 0, log: [] });
  assert.deepEqual([p.ups, p.wanted, p.ms, p.fullMs, p.stopped], [10, 10, 10 * per, 10 * per, false]);
  // 7 a day with 3 already used in the last 24 h: the run stops after 4
  const used = [now - 3600000, now - 7200000, now - 10800000];
  p = H.planRun(pics, st, { now, perDay: 7, log: used });
  assert.deepEqual([p.ups, p.stopped, p.blocked, p.ms, p.fullMs], [4, true, 'day', 4 * per, 10 * per]);
  // upscales older than 24 h drop out of the window during the run
  p = H.planRun(pics, st, { now, perDay: 3, log: [now - 86400000 + 5000, now - 86400000 + 20000] });
  assert.equal(p.ups, 3); // 1 if they never dropped out
  // continue with originals: the rest are saved at original quality
  p = H.planRun(pics, Object.assign({}, st, { onLimit: 'originals' }), { now, perDay: 7, log: used });
  assert.deepEqual([p.ups, p.stopped, p.blocked, p.ms, p.blockedAt], [4, false, 'day', 4 * per + 6 * 1500, now + 4 * per]);
  // paused at the start: nothing is upscaled, originals still come down
  p = H.planRun(pics.concat({ kind: 'video' }), st, { now, perDay: 7, log: [], pausedUntil: now + 3600000 });
  assert.deepEqual([p.ups, p.blocked, p.ms], [0, 'paused', 1500]);
  // max per run skips the rest, counting the upscales this run already did
  p = H.planRun(pics, Object.assign({}, st, { maxUpscalesPerRun: 5 }), { now, perDay: 0, log: [], runUps: 2 });
  assert.deepEqual([p.ups, p.runCapped, p.ms], [3, true, 3 * per]);
  // in words
  const lim = { now, perDay: 7, perDayFrom: 'your Daily cap', log: used };
  const text = H.describePlan(H.planRun(pics, st, lim), st, lim);
  assert.match(text, /^The daily upscale limit \(7 a day, your Daily cap\) stops this run after about 4 upscales: ≈1 min, until about \d\d:\d\d\./);
  assert.match(text, /Upscaling all 10 would take ≈3 min of running with no limit\. That leaves 6 for later, about 1 more day at 7 a day\.$/);
  assert.match(H.describePlan(H.planRun(pics, st, { now, perDay: 0, log: [] }), st, { now, perDay: 0 }), /isn't known yet/);
  assert.match(H.describePlan(H.planRun([{ kind: 'image' }], { quality: 'original' }, { now, log: [] }), { quality: 'original' }, { now }), /^The run takes under a minute, until about /);
});

test('pictures and videos each have their own quality', () => {
  const both = { quality: 'upscaled', videoQuality: 'upscaled', imageUpscale: '2K', videoUpscale: '1080p', upscalePauseMinSec: 0, upscalePauseMaxSec: 0, delayMs: 0 };
  const vidsOnly = Object.assign({}, both, { quality: 'original' });
  assert.equal(H.wantsUpscale('image', both), true);
  assert.equal(H.wantsUpscale('video', both), true);
  assert.equal(H.wantsUpscale('image', vidsOnly), false);
  assert.equal(H.wantsUpscale('video', { quality: 'upscaled' }), false);
  assert.equal(H.wantsUpscale('unknown', both), false);
  assert.equal(H.anyUpscale(vidsOnly), true);
  assert.equal(H.anyUpscale({ quality: 'original', videoQuality: 'original' }), false);
  assert.equal(H.pickUpscaleSize('video', both), '1080p');
  assert.equal(H.pickUpscaleSize('image', both), '2K');
  assert.equal(H.doneKey('m1', false, '4K'), 'm1');
  assert.equal(H.doneKey('m1', true, '2K'), 'm1|up'); // same key as before sizes were tracked
  assert.equal(H.doneKey('m1', true, '1080p'), 'm1|up');
  assert.equal(H.doneKey('m1', true, ''), 'm1|up');
  assert.equal(H.doneKey('m1', true, '4 K'), 'm1|up:4k');
  assert.equal(H.upscalable({ kind: 'image' }, both), true);
  assert.equal(H.upscalable({ kind: 'image', inGrid: false }, both), false); // a reference image Flow's grid doesn't show
  assert.equal(H.isUploadedFile({ title: '39019702f1307bdb9580d0ab2a78f1ce.jpg' }), true);
  assert.equal(H.isUploadedFile({ title: 'my-upload.PNG' }), true);
  assert.equal(H.isUploadedFile({ title: 'a knight on a horse at dawn' }), false);
  assert.equal(H.isUploadedFile({ title: '' }), false);
  assert.equal(H.thumbUrl({ urls: { poster: ['https://lh3.googleusercontent.com/asb/TK1X=s256'] } }), 'https://lh3.googleusercontent.com/asb/TK1X=s96');
  assert.equal(H.thumbUrl({ urls: { poster: [] } }), '');
  const items = [{ kind: 'image' }, { kind: 'video' }, { kind: 'video' }];
  assert.equal(H.describeMatches(items, both), '1 picture would be upscaled to 2K, 2 videos would be upscaled to 1080p');
  assert.equal(H.describeMatches(items, vidsOnly), '1 picture saved at original quality, 2 videos would be upscaled to 1080p');
  assert.equal(H.estimateRunMs(items, vidsOnly, 10000, 40000), 1500 + 2 * (40000 + 3000));
});

test('deferred reasons group and the history marks read per quality', () => {
  const g = H.groupDeferred([{ reason: 'a' }, { reason: 'b' }, { reason: 'b' }, { reason: 'c' }, { reason: 'b' }]);
  assert.deepEqual(g[0], { reason: 'b', n: 3 });
  assert.equal(g.length, 3);
  assert.deepEqual(H.groupDeferred([]), []);
  const up = { images: true, quality: 'upscaled', imageUpscale: '2K' }, orig = { images: true, quality: 'original' };
  const it = { mediaId: 'm1', kind: 'image' };
  assert.equal(H.markKey(it, up), 'm1|up');
  assert.equal(H.markKey(it, orig), 'm1');
  assert.equal(H.markState(it, up, {}), '');
  assert.equal(H.markState(it, up, { m1: { name: 'x' } }), 'original'); // saved at original, still waits for 2K
  assert.equal(H.markState(it, orig, { m1: { name: 'x' } }), 'saved');
  assert.equal(H.markState(it, up, { 'm1|up': { manual: true } }), 'marked');
  assert.equal(H.markState(it, up, { 'm1|up': { name: 'x' }, m1: {} }), 'saved');
});

test('last saved spots are kept per project and quality and hold before anything left unsaved', () => {
  const s2k = { images: true, quality: 'upscaled', imageUpscale: '2K', videoUpscale: '1080p' }, s1k = { images: true, quality: 'original', imageUpscale: '2K' };
  const P = U(7), pic = (n, createdMs, extra) => ({ mediaId: U(n), projectId: P, kind: 'image', inGrid: true, title: 'a prompt', createdMs, ...extra });
  assert.equal(H.spotKey(pic(1, 1), s2k), 'image|up');
  assert.equal(H.spotKey(pic(1, 1), s1k), 'image');
  assert.equal(H.spotKey(pic(1, 1), { ...s2k, imageUpscale: '4K' }), 'image|up:4k');
  assert.equal(H.spotKey(pic(1, 1, { inGrid: false }), s2k), 'image', 'not upscalable, so it counts as an original');

  const spots = {}, held = new Map();
  assert.equal(H.advanceSpot(spots, pic(1, 100), s2k, held, 5), true);
  assert.equal(H.spotFor(spots, pic(9, 1), s2k), 100);
  assert.equal(H.spotFor(spots, pic(9, 1), s1k), null, '1K and 2K do not share a spot');
  H.holdSpot(held, pic(2, 200), s2k); // failed or deferred
  assert.equal(H.advanceSpot(spots, pic(3, 300), s2k, held, 5), false);
  assert.equal(H.spotFor(spots, pic(9, 1), s2k), 100, 'the next run tries the held picture again');
  assert.equal(H.advanceSpot(spots, pic(3, 300), s1k, held, 5), true, 'a hold at 2K does not touch 1K');
  assert.equal(H.advanceSpot(spots, pic(4, 50), s2k, new Map(), 5), false, 'an older save never moves it back');
  assert.equal(H.advanceSpot(spots, pic(5, 900, { inGrid: false }), s2k, new Map(), 5), false, 'items outside the grid never move it');
  assert.equal(H.advanceSpot(spots, pic(5, 900, { trashed: true }), s2k, new Map(), 5), false);

  H.rewindSpots(spots, [pic(6, 40)], s2k);
  assert.equal(H.spotFor(spots, pic(9, 1), s2k), 40, 'taking a picture out of the history moves the spot back to it');
  assert.equal(H.spotFor(spots, pic(9, 1), s1k), 300);
  assert.match(H.describeSpots(spots[P], s2k), /^Original .* · 2K /);
  assert.equal(H.describeSpots(undefined, s2k), '');
});

test('spots are worked out from the manifest, ignoring hand marks, uploads, copies and failed saves', () => {
  const P = U(7), pic = (n, createdMs, extra) => ({ mediaId: U(n), projectId: P, kind: 'image', inGrid: true, title: 'a prompt', createdMs, ...extra });
  const items = [pic(1, 100), pic(2, 500), pic(3, 900), pic(4, 950, { title: 'abc.jpg' }), pic(5, 990, { inGrid: false, hidden: 'upscale' }), pic(6, 995)];
  const row = (n, savedAt, quality, status) => ({ mediaId: U(n), savedAt, quality, status: status || 'saved' });
  const manifest = [
    row(3, '2026-10-23T00:00:00Z', '2K Upscaled'), // an early one-off, newest picture but not the last save
    row(2, '2026-10-30T00:00:00Z', '2K Upscaled'),
    row(1, '2026-10-29T00:00:00Z', 'original'),
    row(4, '2026-10-31T00:00:00Z', 'original'), // an upload saved during a 2K run
    row(5, '2026-11-04T00:00:00Z', 'original'), // one of Flow's stored copies
    row(6, '2026-11-05T00:00:00Z', '', 'failed: nope'),
  ];
  const done = { [U(1)]: {}, [`${U(2)}|up`]: {}, [`${U(3)}|up`]: {}, [U(4)]: {}, [U(5)]: {} };
  const spots = {};
  assert.equal(H.seedSpots(spots, items, manifest, done), true);
  assert.equal(spots[P]['image|up'].createdMs, 500);
  assert.equal(spots[P].image.createdMs, 100);
  spots[P]['image|up'].createdMs = 700;
  assert.equal(H.seedSpots(spots, items, manifest, done), false, 'a spot it already has stays');
  assert.equal(spots[P]['image|up'].createdMs, 700);
  const cleared = {};
  assert.equal(H.seedSpots(cleared, items, manifest, {}), false, 'history cleared, nothing to work out');
  const marked = {};
  H.seedSpots(marked, items, manifest, { [`${U(2)}|up`]: { manual: true } });
  assert.deepEqual(marked, {}, 'a hand mark is not a save');
});

test('filterItems starts from the last saved picture and counts hand marks', () => {
  const P = U(7), pic = (n, createdMs) => ({ mediaId: U(n), projectId: P, kind: 'image', inGrid: true, title: 'a prompt', createdMs, urls: { content: [], poster: [], other: [] } });
  const base = { images: true, videos: false, quality: 'upscaled', imageUpscale: '2K', skipDone: true, fromLastSaved: true, keywordInclude: '', keywordExclude: '', modelFilter: '' };
  const items = [pic(1, 100), pic(2, 200), pic(3, 300), pic(4, 400), { ...pic(5, 150), inGrid: false, hidden: 'edit' }];
  const spots = { [P]: { 'image|up': { createdMs: 200 }, image: { createdMs: 400 } } };
  const done = { [`${U(1)}|up`]: { name: 'x' }, [`${U(3)}|up`]: { manual: true } };
  let f = H.filterItems(items, { ...base, includeEditVersions: true }, { spots, done });
  assert.deepEqual(f.keep.map((i) => i.mediaId), [U(5), U(2), U(4)], 'the spot itself stays in, in case others share its time; edit versions ignore spots');
  assert.equal(f.skippedDone, 2);
  assert.equal(f.skippedMarked, 1);
  f = H.filterItems(items.slice(0, 4), { ...base, skipDone: false }, { spots });
  assert.equal(f.skippedBehind, 1, 'pic 1 is older than the spot');
  f = H.filterItems(items.slice(0, 4), { ...base, quality: 'original' }, { spots, done: {} });
  assert.deepEqual(f.keep.map((i) => i.mediaId), [U(4)], '1K goes by its own spot');
  f = H.filterItems(items.slice(0, 4), { ...base, sinceLocal: new Date(350).toISOString() }, { spots, done: {} });
  assert.deepEqual(f.keep.map((i) => i.mediaId), [U(4)], 'a From later than the spot still applies');
  f = H.filterItems(items.slice(0, 4), { ...base, fromLastSaved: false }, { spots: null, done: {} });
  assert.equal(f.keep.length, 4, 'with the box off nothing is held back');
});

test('upscaleFailureStep: "Upscaling failed!" is retried, not taken for the daily limit', () => {
  const refused = { refused: true }, other = {};
  assert.deepEqual(H.upscaleFailureStep(refused, 1, false), { step: 'retry', waitMs: 60000 });
  assert.deepEqual(H.upscaleFailureStep(refused, 2, false), { step: 'retry', waitMs: 300000 });
  assert.deepEqual(H.upscaleFailureStep(refused, 3, false), { step: 'retry', waitMs: 900000 });
  assert.equal(H.upscaleFailureStep(refused, 4, false).step, 'giveUp');
  assert.equal(H.upscaleFailureStep(refused, 1, true).step, 'stillRefused', 'a failed check stops straight away');
  assert.equal(H.upscaleFailureStep({ limit: true }, 1, false).step, 'limit');
  assert.equal(H.upscaleFailureStep({ defer: true }, 9, false).step, 'other');
  assert.equal(H.upscaleFailureStep(other, 2, false).step, 'other', 'two script errors are not a limit');
  assert.equal(H.upscaleFailureStep(other, 5, false).step, 'giveUp');
});

test('describePlan: a recorded pause says Download checks it first', () => {
  const now = Date.now(), st = { quality: 'upscaled', images: true, onLimit: 'stop', delayMs: 0 };
  const lim = { now, perDay: 0, log: [], pausedUntil: now + 3600000 };
  assert.match(H.describePlan(H.planRun([{ kind: 'image', mediaId: 'a' }], st, lim), st, lim), /tries one upscale first/);
});

test('folder bar: counts every run at the chosen quality, ignores dates and keeps the Trash out', () => {
  const base = { images: true, videos: false, quality: 'upscaled', videoQuality: 'original', imageUpscale: '2K', skipDone: true, sinceLocal: '2099-01-01T00:00', keywordInclude: 'nomatch', includeTrash: true };
  const items = [
    { mediaId: 'a', kind: 'image', title: 'one', createdMs: 1 },
    { mediaId: 'b', kind: 'image', title: 'two', createdMs: 2 },
    { mediaId: 'c', kind: 'image', title: 'three', createdMs: 3 },
    { mediaId: 'd', kind: 'image', title: 'in trash', createdMs: 4, trashed: true },
    { mediaId: 'e', kind: 'image', title: 'photo.jpg', createdMs: 5 },
  ];
  const f = H.folderItems(items, base);
  assert.deepEqual(f.map((i) => i.mediaId), ['a', 'b', 'c', 'e']);
  // a 2K counts, an original of a generated picture doesn't, an uploaded file's original does
  const done = { [H.doneKey('a', true, '2K')]: {}, b: {}, e: {} };
  assert.equal(H.countSaved(f, base, done), 2);
  const orig = Object.assign({}, base, { quality: 'original' });
  assert.equal(H.countSaved(f, orig, done), 2);
  assert.equal(H.folderQualityLabel(base), '2K');
  assert.equal(H.folderQualityLabel(orig), '1K');
  const bar = H.folderBarInfo({ saved: 3816, total: 7105, label: '2K', projects: 1 });
  assert.equal(bar.name, 'Folder · 2K');
  assert.equal(bar.nums, '3,816 / 7,105 saved');
  assert.equal(H.barPct(bar.frac), 54);
  assert.equal(H.folderBarInfo({ saved: 0, total: 0 }), null);
  assert.equal(H.barPct(7104 / 7105), 99);
  assert.equal(H.barPct(1), 100);
});

test('run bar: goes to the limit when one ends the run, otherwise follows the selection', () => {
  const lim = H.runBarInfo(50, 3736, { plan: { stopped: true, ups: 42, wanted: 3700 }, runUps: 18 });
  assert.equal(lim.name, 'This run · until the upscale limit');
  assert.equal(lim.nums, '18 / 60 upscales');
  assert.equal(H.barPct(lim.frac), 30);
  const atLimit = H.runBarInfo(70, 3736, { plan: { stopped: true, ups: 0, wanted: 3600 }, runUps: 185 });
  assert.equal(atLimit.name, 'This run · at the expected limit');
  assert.equal(atLimit.frac, 1);
  assert.equal(H.runBarInfo(5, 500, { plan: { runCapped: true, ups: 5, wanted: 400 }, runUps: 5 }).name, 'This run · until your Max per run');
  const probe = H.runBarInfo(0, 100, { plan: { blocked: 'paused', ups: 0, wanted: 100 }, probing: true });
  assert.equal(probe.frac, 0);
  assert.match(probe.name, /check the limit/);
  // not upscaling, part of the folder: the selection
  const sel = H.runBarInfo(25, 100, { plan: { wanted: 0, ups: 0 }, limitUnknown: true, coversFolder: false });
  assert.equal(sel.name, 'This run');
  assert.equal(sel.nums, '25 / 100');
  assert.equal(sel.hidden, false);
  // not upscaling, everything that's left: the folder bar says it all
  assert.equal(H.runBarInfo(25, 100, { plan: { wanted: 0, ups: 0 }, limitUnknown: true, coversFolder: true }).hidden, true);
  // upscaling everything left with no known limit: keep it, since the run may stop
  const unk = H.runBarInfo(25, 100, { plan: { wanted: 75, ups: 75 }, limitUnknown: true, coversFolder: true });
  assert.equal(unk.name, 'This run · limit not known yet');
  assert.equal(unk.hidden, false);
});

test('run bar: the end of a run shows what really happened', () => {
  const lim = H.runBarInfo(30, 3736, { plan: { stopped: true, ups: 150, wanted: 3700 }, runUps: 30 });
  const cut = H.finalRunBar(lim, 31, 31, 3736, false);
  assert.equal(cut.nums, '31 / 180 upscales');
  assert.equal(H.barPct(cut.frac), 17);
  const sel = H.runBarInfo(40, 100, { plan: { wanted: 0, ups: 0 } });
  assert.equal(H.finalRunBar(sel, 0, 100, 100, true).frac, 1);
  assert.equal(H.finalRunBar(sel, 0, 41, 100, false).nums, '41 / 100');
  const probe = H.runBarInfo(0, 100, { plan: {}, probing: true });
  assert.equal(H.finalRunBar(probe, 0, 0, 100, false).name, 'This run');
});

test('size menu: a picture already 2K uses its original, and only a greyed size at or below the wanted one is the limit', () => {
  const e = (text, disabled) => ({ text, disabled: !!disabled });
  // Nano Banana 3 pictures (live, 2026-12-13): made at 2K, upscales only to 4K and 8K, both locked on the plan
  const native = H.readSizeMenu([e('2K Original size (2K)'), e('4K Upscaled', 1), e('8K Upscaled', 1)], '2K', 'Upscal');
  assert.equal(native.native, 0);
  assert.deepEqual(native.limitGreyed, []);
  // older 1K pictures: upscale to 2K as before
  assert.deepEqual(H.readSizeMenu([e('1K Original size'), e('2K Upscaled'), e('4K Upscaled', 1)], '2K', 'Upscal'), { native: -1, limitGreyed: [] });
  // 2K greyed out is still read as the limit
  assert.deepEqual(H.readSizeMenu([e('1K Original size'), e('2K Upscaled', 1), e('4K Upscaled', 1)], '2K', 'Upscal').limitGreyed, ['2K Upscaled']);
  // videos: a 720p original never stands in for 1080p, and the GIF never counts
  assert.equal(H.readSizeMenu([e('270p Animated GIF'), e('720p Original size'), e('1080p Upscaled')], '1080p', 'Upscal').native, -1);
  assert.equal(H.sizeRank('2K Original size (2K)'), 2000);
  assert.equal(H.sizeRank('1080p Upscaled'), 1080);
});

test('run lock: another tab running blocks a start; its own lock, none, or a stale one does not', () => {
  const now = 1_000_000_000;
  assert.equal(H.runLockBlocks({ id: 'other', at: now - 20000 }, 'me', now), true);
  assert.equal(H.runLockBlocks({ id: 'me', at: now - 20000 }, 'me', now), false);
  assert.equal(H.runLockBlocks(null, 'me', now), false);
  assert.equal(H.runLockBlocks({ id: 'other', at: now - 10 * 60000 }, 'me', now), false); // that tab was closed
});

test('estimates: pictures that look made at 2K (about 3 MB) are not counted as upscales', () => {
  const st = { quality: 'upscaled', imageUpscale: '2K', images: true, upscalePauseMinSec: 3, upscalePauseMaxSec: 5, delayMs: 400 };
  const now = Date.UTC(2026, 11, 13, 20);
  const small = Array.from({ length: 4 }, (_, i) => ({ kind: 'image', mediaId: 's' + i, sizeBytes: 950000 }));
  const big = Array.from({ length: 6 }, (_, i) => ({ kind: 'image', mediaId: 'b' + i, sizeBytes: 3100000 }));
  const p = H.planRun(small.concat(big), st, { now, perDay: 2, log: [] });
  assert.equal(p.wanted, 4); // only the 1K ones need an upscale
  assert.ok(H.estimateRunMs(big, st, 12000) < H.estimateRunMs(big.slice(0, 1).map((b) => ({ ...b, sizeBytes: 900000 })), st, 12000) * 2);
  // 4K wanted: a 2K picture still needs its upscale
  assert.equal(H.planRun(big, { ...st, imageUpscale: '4K' }, { now, perDay: 0, log: [] }).wanted, 6);
});

// 0.3.24: live 2026-12-14, entry d[3] is true on exactly the pictures hearted in Flow (39 of 63, each
// one a grid tile whose heart reads "Remove favorite") and null on the rest.
test('readAssetEntry and extractItems read the favorite heart from entry d[3]', () => {
  const SEC = 1787767332;
  const entry = (media, title, fav = null, trash = null) => [U(900 + parseInt(media, 10) % 100), null, null, [title, [SEC, 0], trash, fav, media, null, [SEC + 20, 0]], U(7)];
  assert.equal(H.readAssetEntry(entry(U(1), 'hearted', true)).favorite, true);
  assert.equal(H.readAssetEntry(entry(U(2), 'plain')).favorite, false);
  assert.equal(H.readAssetEntry(entry(U(3), 'binned', null, true)).favorite, false, 'the Trash flag is d[2], not d[3]');
  const rec = (media, inputs = []) => [media, U(7), U(800 + parseInt(media, 10) % 100), null, null,
    [[SEC, 0], null, null, null, null, 'https://lh3.googleusercontent.com/asb/T', [null, null, 'a prompt', [inputs.map(([t, id]) => [null, t, id])], 1], null, null, 1, 'https://lh3.googleusercontent.com/asb/T', null, null, 974606]];
  const payload = [null, [entry(U(1), 'hearted', true), entry(U(2), 'plain'), entry(U(3), 'hearted, then binned', true, true)],
    [rec(U(1), [[2, U(11)]]), rec(U(2)), rec(U(3)), rec(U(11))]];
  const { items, stats } = H.extractItems(payload);
  const by = (n) => items.find((i) => i.mediaId === U(n));
  assert.equal(by(1).favorite, true);
  assert.equal(by(2).favorite, false);
  assert.equal(by(11).favorite, false, 'an earlier version stacked under a hearted tile has no entry, so no heart');
  assert.equal(stats.favorites, 2);
  assert.ok(items.every((i) => typeof i.favorite === 'boolean'));

  const base = { images: true, videos: true, includeUndated: true, skipDone: false, quality: 'original', videoQuality: 'original' };
  const kept = (extra) => H.filterItems(items, Object.assign({}, base, extra)).keep.map((i) => i.mediaId).sort();
  assert.deepEqual(kept({}), [U(1), U(2)]);
  assert.deepEqual(kept({ favoritesOnly: true }), [U(1)]);
  assert.deepEqual(kept({ favoritesOnly: true, includeTrash: true }), [U(1), U(3)].sort(), 'a hearted picture in the Trash comes only with the Trash box');
  assert.deepEqual(kept({ favoritesOnly: true, includeEditVersions: true }), [U(1)]);
  const f = H.filterItems(items, Object.assign({}, base, { favoritesOnly: true }));
  assert.equal(f.skippedNotFavorite, 1);
  assert.match(H.skipSummary(f), /1 not favorites/);
  assert.deepEqual(H.folderItems(items, Object.assign({}, base, { favoritesOnly: true })).map((i) => i.mediaId).sort(), [U(1), U(2)], 'the folder bar counts the whole project');
});

test('Favorites only ignores Last saved, and its saves never seed a spot', () => {
  const P = U(7), pic = (n, createdMs, favorite) => ({ mediaId: U(n), projectId: P, kind: 'image', inGrid: true, title: 'a prompt', createdMs, favorite: !!favorite, urls: { content: [], poster: [], other: [] } });
  const items = [pic(1, 100, true), pic(2, 200), pic(3, 300, true), pic(4, 400)];
  const base = { images: true, videos: false, quality: 'original', imageUpscale: '2K', skipDone: true, fromLastSaved: true, keywordInclude: '', keywordExclude: '', modelFilter: '' };
  const spots = { [P]: { image: { createdMs: 350 } } };
  assert.deepEqual(H.filterItems(items, base, { spots, done: {} }).keep.map((i) => i.mediaId), [U(4)]);
  assert.deepEqual(H.filterItems(items, { ...base, favoritesOnly: true }, { spots, done: {} }).keep.map((i) => i.mediaId), [U(1), U(3)], 'a picture hearted after newer ones were saved is still found');
  assert.deepEqual(H.filterItems(items, { ...base, favoritesOnly: true }, { spots, done: { [U(1)]: { name: 'x' } } }).keep.map((i) => i.mediaId), [U(3)], 'the history still skips what is saved');

  const manifest = [{ mediaId: U(3), savedAt: '2026-12-14T00:00:00Z', quality: 'original', status: 'saved', favoritesOnly: true }];
  const fresh = {};
  assert.equal(H.seedSpots(fresh, items, manifest, { [U(3)]: { name: 'x' } }), false, 'picture 2 is still unsaved before it');
  assert.deepEqual(fresh, {});
});

// Plays a run's saves the way the run loop does: each kept item is saved at the quality wanted (or at savedAs),
// recorded in the history, and given a manifest row that says noSpot when its save didn't move the spot.
function playRun(H, items, settings, spots, done, held, o) {
  o = o || {};
  const rows = [];
  for (const it of items) {
    if (o.fail && o.fail.includes(it.mediaId)) { H.holdSpot(held, it, settings); continue; }
    const savedKey = o.savedAs === 'original' ? H.doneKey(it.mediaId, false) : H.markKey(it, settings);
    done[savedKey] = { name: 'x' };
    const moved = H.spotAfterSave(spots, held, it, settings, { savedKey, noUpscale: false, test: !!o.test, at: 5 });
    rows.push({ mediaId: it.mediaId, savedAt: `2026-12-14T00:00:0${rows.length}Z`, quality: savedKey.includes('|up') ? '2K Upscaled' : 'original', status: 'saved', ...(moved ? {} : { noSpot: true }) });
  }
  return rows;
}

test('a run narrowed by Prompt or Model filters never moves Last saved, so a full Scan still finds what they left out', () => {
  const P = U(7), pic = (n, createdMs, title, model) => ({ mediaId: U(n), projectId: P, kind: 'image', inGrid: true, title, model, createdMs, urls: { content: [], poster: [], other: [] } });
  const items = [pic(1, 100, 'a cat', 'NARWHAL'), pic(2, 200, 'a dog', 'GEM_PIX'), pic(3, 300, 'a cat', 'NARWHAL')];
  const base = { images: true, videos: false, quality: 'original', imageUpscale: '2K', skipDone: true, fromLastSaved: true, keywordInclude: '', keywordExclude: '', modelFilter: '', favoritesOnly: false };

  assert.equal(H.narrowsRun(base), false);
  assert.equal(H.narrowsRun({ ...base, sinceLocal: '2026-12-01T00:00', untilLocal: '2026-12-10T00:00' }), false, 'a From is the start on purpose');
  assert.equal(H.narrowsRun({ ...base, keywordInclude: ' , ' }), false, 'blank terms filter nothing');
  assert.equal(H.narrowsRun({ ...base, favoritesOnly: true }), true);

  for (const filter of [{ keywordInclude: 'cat' }, { keywordExclude: 'dog' }, { keywordInclude: '/c.t/' }, { modelFilter: 'NARWHAL' }]) {
    const settings = { ...base, ...filter }, what = JSON.stringify(filter);
    assert.equal(H.narrowsRun(settings), true, what);
    const spots = {}, done = {};
    const f = H.filterItems(items, settings, { spots, done });
    assert.deepEqual(f.keep.map((i) => i.mediaId), [U(1), U(3)], what);
    const rows = playRun(H, f.keep, settings, spots, done, new Map());
    assert.deepEqual(spots, {}, `${what}: the spot stays where it was`);
    assert.ok(rows.every((r) => r.noSpot), `${what}: its rows say noSpot`);
    assert.equal(H.seedSpots(spots, items, rows, done), false, `${what}: a Scan doesn't take a spot from its saves`);
    assert.deepEqual(H.filterItems(items, base, { spots, done }).keep.map((i) => i.mediaId), [U(2)], `${what}: the next full Scan still finds picture 2`);
  }

  // A filtered run with a spot already set leaves it where it was too.
  const spots = { [P]: { image: { createdMs: 50, at: 1 } } }, done = {};
  playRun(H, [items[0], items[2]], { ...base, modelFilter: 'NARWHAL' }, spots, done, new Map());
  assert.equal(spots[P].image.createdMs, 50);
  // The same saves without a filter do move it: nothing was left out in between.
  const plain = {};
  playRun(H, items, base, plain, {}, new Map());
  assert.equal(plain[P].image.createdMs, 300);
});

test('a first run with unticked or failed pictures, or a Test 1, leaves nothing a later Scan seeds Last saved from', () => {
  const P = U(7), pic = (n, createdMs) => ({ mediaId: U(n), projectId: P, kind: 'image', inGrid: true, title: 'a prompt', createdMs, urls: { content: [], poster: [], other: [] } });
  const items = [pic(1, 100), pic(2, 200), pic(3, 300), pic(4, 400)];
  const base = { images: true, videos: false, quality: 'original', imageUpscale: '2K', skipDone: true, fromLastSaved: true, keywordInclude: '', keywordExclude: '', modelFilter: '' };
  const next = (spots, done) => H.filterItems(items, base, { spots, done }).keep.map((i) => i.mediaId);

  // Pictures 1 and 3 unticked in Matching items: they hold the spot, so this run sets none.
  let spots = {}, done = {}, held = new Map();
  for (const it of [items[0], items[2]]) H.holdSpot(held, it, base);
  let rows = playRun(H, [items[1], items[3]], base, spots, done, held);
  assert.deepEqual(spots, {});
  assert.ok(rows.every((r) => r.noSpot));
  assert.equal(H.seedSpots(spots, items, rows, done), false, 'the next Scan must not seed the spot at picture 4');
  assert.deepEqual(next(spots, done), [U(1), U(3)], 'the unticked pictures show up in the next Scan');
  // Rows from before 0.3.18, which kept no spots, still seed one.
  const old = rows.map((r) => { const c = { ...r }; delete c.noSpot; return c; });
  const seeded = {};
  assert.equal(H.seedSpots(seeded, items, old, done), true);
  assert.equal(seeded[P].image.createdMs, 400);

  // Test 1 saves just the newest picture; the Download after it must still find the rest.
  spots = {}; done = {};
  rows = playRun(H, items.slice(-1), base, spots, done, new Map(), { test: true });
  assert.deepEqual(spots, {});
  assert.equal(H.seedSpots(spots, items, rows, done), false);
  assert.deepEqual(next(spots, done), [U(1), U(2), U(3)]);

  // Picture 2 fails: picture 1 still moves the spot, the saves after the failure don't.
  spots = {}; done = {};
  rows = playRun(H, items, base, spots, done, new Map(), { fail: [U(2)] });
  assert.equal(spots[P].image.createdMs, 100);
  assert.deepEqual(rows.map((r) => !!r.noSpot), [false, true, true]);
  assert.deepEqual(next(spots, done), [U(2)]);

  // A 2K run that saved originals instead holds the spot at the first of them.
  const s2k = { ...base, quality: 'upscaled' };
  spots = {}; done = {}; held = new Map();
  rows = playRun(H, items, s2k, spots, done, held, { savedAs: 'original' });
  assert.deepEqual(spots, {});
  assert.equal(H.seedSpots(spots, items, rows, done), false);
  assert.deepEqual(H.filterItems(items, s2k, { spots, done }).keep.map((i) => i.mediaId), [U(1), U(2), U(3), U(4)], 'all four still wait for 2K');
});

console.log(`\n${passed} test(s) passed${process.exitCode ? ', with failures' : ''}.`);
