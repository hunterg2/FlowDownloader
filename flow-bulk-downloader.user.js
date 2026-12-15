// ==UserScript==
// @name         Flow Bulk Downloader
// @namespace    https://github.com/hunterg2/FlowDownloader
// @version      0.3.25
// @description  Bulk-download every image/video in your Google Flow projects created since a chosen date, at original or upscaled quality, with manifests, folders, filters and rate-limit handling. Runs entirely inside your signed-in flow.google.com tab.
// @author       hunterg2
// @homepageURL  https://github.com/hunterg2/FlowDownloader
// @supportURL   https://github.com/hunterg2/FlowDownloader/issues
// @updateURL    https://raw.githubusercontent.com/hunterg2/FlowDownloader/main/flow-bulk-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/hunterg2/FlowDownloader/main/flow-bulk-downloader.user.js
// @match        https://flow.google.com/*
// @match        https://labs.google/fx/tools/flow*
// @run-at       document-idle
// @sandbox      raw
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      flow-content.google
// @connect      googleusercontent.com
// @connect      flow.google.com
// @noframes
// ==/UserScript==

/*
  HOW IT WORKS (short version)
  ----------------------------
  Flow's web app (flow.google.com, Sept 2026 rewrite) talks to its backend through
  Google's "batchexecute" RPC endpoint. Two of those RPCs are all we need for
  original-quality files, and neither is reCAPTCHA-gated:

    Zzl0ze  -> list every media item in a project (title, created time, media id, kind)
    as29s   -> for one media id, return fresh *signed* download URLs on flow-content.google

  The script signs requests the same way the page does (session cookies + the
  page's own `at`/`f.sid`/`bl` tokens from window.WIZ_global_data), so it only
  works while you are signed in and the Flow tab is open. Nothing is sent to any
  third party; all state lives in Tampermonkey storage on this machine.

  UPSCALED QUALITY
  ----------------
  Flow's "2K / 4K Upscaled" image download is computed on demand by a
  reCAPTCHA-protected RPC that only Flow's own page code can call. So for
  "Upscaled" quality the script drives Flow's own UI: it finds each picture's
  (or video's) tile in the project grid, opens the tile's Download menu and picks
  the upscaled entry (2K for pictures, 1080p for videos). Flow performs the upscale and the download; the script paces
  the clicks, waits for each file, watches Flow's toasts for "upscale failed"
  and the daily limit, and renames the file when it can intercept it.

  LEARN MODE
  ----------
  Google renames RPC ids and menu labels with frontend builds. With "Learn from
  my clicks" on, the script passively watches the page's own traffic and the
  menus you use while you download one picture by hand, then proposes the
  RPC ids / labels it observed. "Apply learned" writes them into Advanced.

  If a scan returns nothing, use Diagnose: it exports a redacted JSON sample of
  what the page returned so the parser can be adapted.
*/

(function () {
  'use strict';

  const IS_NODE = typeof module !== 'undefined' && module.exports && typeof window === 'undefined';
  const PAGE = typeof unsafeWindow !== 'undefined' ? unsafeWindow : (typeof window !== 'undefined' ? window : {});
  const VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '0.3.25';

  // ---------------------------------------------------------------------------
  // Pure helpers (also exported for unit tests)
  // ---------------------------------------------------------------------------

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const CONTENT_HOST = 'flow-content.google';
  const POSTER_HOST = 'googleusercontent.com';
  const FLOW_LAUNCH_MS = Date.UTC(2025, 0, 1); // anything older than this is not a Flow creation time
  const MODEL_RE = /^(veo[_0-9a-z.]*|abra_[a-z0-9_]+|omni[_a-z0-9]*|GEM_PIX[_0-9]*|NARWHAL|HARBOR_SEAL|IMAGEN[_0-9.]*|R2I|nano[_a-z0-9]*|gemini[_a-z0-9.]*image[_a-z0-9.]*)$/i;
  const TIER_NAMES = { 0: 'Unspecified', 1: 'Pro', 2: 'Ultra', 3: 'Free', 4: 'Unsubscribed (credits left)', 5: 'Zero', 6: 'Exempt', 7: 'Gemnova', 8: 'Ultra 1.5' };

  const isUuid = (s) => typeof s === 'string' && UUID_RE.test(s);
  const uniq = (arr) => Array.from(new Set(arr));
  const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function epochMs(n) {
    if (typeof n !== 'number' || !isFinite(n)) return null;
    if (n > 1e9 && n < 4e9) return n * 1000;
    if (n > 1e12 && n < 4e12) return n;
    if (n > 1e15 && n < 4e15) return n / 1e3;
    if (n > 1e18 && n < 4e18) return n / 1e6;
    return null;
  }
  function tsPairMs(v) {
    if (!Array.isArray(v) || v.length < 1 || v.length > 2) return null;
    if (typeof v[0] !== 'number') return null;
    const base = epochMs(v[0]);
    if (base == null) return null;
    if (v.length === 2) {
      if (typeof v[1] !== 'number' || v[1] < 0 || v[1] >= 1e9) return null;
      return base + Math.floor(v[1] / 1e6);
    }
    return base;
  }
  function isoMs(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return null;
    const t = Date.parse(v);
    return isNaN(t) ? null : t;
  }
  function guessCreatedMs(node) {
    const strong = [], weak = [];
    const walk = (n, depth) => {
      if (depth > 12) return;
      if (Array.isArray(n)) {
        const p = tsPairMs(n);
        if (p != null && p >= FLOW_LAUNCH_MS) { strong.push(p); return; }
        for (const c of n) walk(c, depth + 1);
      } else if (typeof n === 'string') {
        const t = isoMs(n);
        if (t != null && t >= FLOW_LAUNCH_MS) strong.push(t);
      } else if (typeof n === 'number') {
        const t = epochMs(n);
        if (t != null && t >= FLOW_LAUNCH_MS) weak.push(t);
      }
    };
    walk(node, 0);
    const pool = strong.length ? strong : weak;
    return pool.length ? Math.min(...pool) : null;
  }

  function scanJsonEnd(s, start) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') { depth--; if (depth === 0) return i + 1; }
    }
    return -1;
  }
  function parseBatchResponse(text) {
    let body = String(text || '');
    if (body.startsWith(")]}'")) {
      const nl = body.indexOf('\n');
      body = nl === -1 ? '' : body.slice(nl + 1);
    }
    const frames = [];
    let i = 0;
    while (i < body.length) {
      const start = body.indexOf('[', i);
      if (start === -1) break;
      const end = scanJsonEnd(body, start);
      if (end === -1) break;
      let chunk;
      try { chunk = JSON.parse(body.slice(start, end)); } catch (e) { i = start + 1; continue; }
      i = end;
      if (!Array.isArray(chunk)) continue;
      for (const entry of chunk) {
        if (!Array.isArray(entry) || entry[0] !== 'wrb.fr') continue;
        const rpcid = entry[1];
        if (typeof entry[2] === 'string' && entry[2].length) {
          let payload;
          try { payload = JSON.parse(entry[2]); } catch (e) { payload = entry[2]; }
          frames.push({ rpcid, payload, error: null });
        } else {
          frames.push({ rpcid, payload: null, error: entry[5] != null ? entry[5] : (entry[3] != null ? entry[3] : 'unknown error') });
        }
      }
    }
    return frames;
  }

  function collectUrls(node, out, depth) {
    out = out || []; depth = depth || 0;
    if (depth > 14) return out;
    if (typeof node === 'string') {
      if (node.startsWith('https://') || node.startsWith('http://')) out.push(node);
    } else if (Array.isArray(node)) {
      for (const c of node) collectUrls(c, out, depth + 1);
    }
    return out;
  }
  function collectStrings(node, out, depth) {
    out = out || []; depth = depth || 0;
    if (depth > 14) return out;
    if (typeof node === 'string') out.push(node);
    else if (Array.isArray(node)) for (const c of node) collectStrings(c, out, depth + 1);
    return out;
  }
  function splitUrls(urls) {
    const content = [], poster = [], other = [];
    for (const u of urls) {
      if (u.includes(CONTENT_HOST + '/')) content.push(u);
      else if (u.includes(POSTER_HOST + '/')) poster.push(u);
      else other.push(u);
    }
    return { content: uniq(content), poster: uniq(poster), other: uniq(other) };
  }
  function kindFromUrls(urls) {
    if (urls.some((u) => u.includes(CONTENT_HOST + '/video/'))) return 'video';
    if (urls.some((u) => u.includes(CONTENT_HOST + '/image/'))) return 'image';
    return null;
  }
  /** First string in a record that looks like a Flow model key. */
  function detectModel(node) {
    for (const s of collectStrings(node)) if (s.length < 60 && MODEL_RE.test(s)) return s;
    return null;
  }
  /** The prompt text from a generation record's details[6][2]. Live (2026-11) it is the prompt as typed;
   *  an older listing nested it as [[text, null, [[1]]]], so the text parts of a nested value are joined,
   *  leaving out ids, links and model keys. Returns '' when there is none. */
  function promptText(v) {
    if (typeof v === 'string') return v.trim();
    if (!Array.isArray(v)) return '';
    const parts = [];
    const walk = (n, depth) => {
      if (depth > 6 || parts.length >= 50) return;
      if (typeof n === 'string') {
        const s = n.trim();
        if (s && !isUuid(s) && !/^https?:\/\//i.test(s) && !(s.length < 60 && MODEL_RE.test(s))) parts.push(s);
      } else if (Array.isArray(n)) for (const c of n) walk(c, depth + 1);
    };
    walk(v, 0);
    return parts.join(' ');
  }

  /** Shape A ("asset entry"): [assetId, folderId, null, [title, [sec,nanos], inTrash, favorite, mediaId, operationId, done], projectId] */
  function readAssetEntry(n) {
    if (!Array.isArray(n) || n.length < 4 || !isUuid(n[0])) return null;
    const d = n[3];
    if (!Array.isArray(d) || d.length < 5 || !isUuid(d[4])) return null;
    const created = tsPairMs(d[1]);
    const titleOk = d[0] == null || typeof d[0] === 'string';
    if (created == null && !titleOk) return null;
    return {
      mediaId: d[4],
      assetId: n[0],
      operationId: isUuid(d[5]) ? d[5] : null,
      projectId: isUuid(n[n.length - 1]) ? n[n.length - 1] : null,
      title: typeof d[0] === 'string' ? d[0] : '',
      createdMs: created,
      // Older notes read d[2] as "is video". Live (2026-11) it is true exactly on the pictures in the
      // project's Trash (405 of 405 on a 7,510-entry project, none outside it); the record gives the kind.
      kind: null,
      trashed: d[2] === true,
      // d[3] is true on the pictures hearted in Flow (live 2026-12-14: 39 of 63, each one a tile whose heart
      // reads "Remove favorite"), null on the rest. Only grid entries carry it.
      favorite: d[3] === true,
      done: d[6],
      gridMs: tsPairMs(d[6]), // the project grid is sorted newest first by this
      urls: splitUrls(collectUrls(n)),
    };
  }
  /** Shape B ("generation record"): [id0, projectId, id2, ?, ?, details[], ?, (videoArm)].
   *  Live flow.google.com (2026-10) puts the downloadable media id at id0 (it equals the asset
   *  entry's d[4] and is what as29s accepts) and the asset id at id2. Older open-source notes had
   *  them the other way round, so extractItems() decides per listing which one links to entries. */
  function readRecord(n) {
    if (!Array.isArray(n) || n.length < 6 || n.length > 10) return null;
    if (!isUuid(n[0]) || !isUuid(n[1]) || !isUuid(n[2])) return null;
    const details = Array.isArray(n[5]) ? n[5] : null;
    if (!details) return null;
    const urls = splitUrls(collectUrls(n));
    const videoArm = n.length >= 8 && n[7] != null;
    const status = details[8] && Array.isArray(details[8]) ? details[8][0] : null;
    const size = typeof details[13] === 'number' ? details[13] : null;
    // details[6] = [?, videoSettings, prompt, [[[null, type, mediaId], ...]], ?]: the pictures this one
    // was made from. Type 1 = an ingredient (reference), 2 = the picture it was edited from, null = the
    // picture it is an upscaled copy of (live, 2026-11).
    const gen = Array.isArray(details[6]) ? details[6] : null;
    const inputs = gen && Array.isArray(gen[3]) && Array.isArray(gen[3][0])
      ? gen[3][0].filter((x) => Array.isArray(x) && isUuid(x[2])).map((x) => ({ type: x[1] == null ? null : x[1], mediaId: x[2] })) : [];
    return {
      mediaId: n[0],
      altId: n[2],
      projectId: n[1],
      title: '',
      createdMs: guessCreatedMs(details),
      kind: kindFromUrls(urls.content) || (videoArm ? 'video' : (n.length === 7 ? 'image' : null)),
      status,
      sizeBytes: size,
      model: detectModel(n),
      hasRecord: true,
      hasPrompt: !!(gen && gen[2]),
      prompt: promptText(gen && gen[2]), // the full prompt; title is Flow's short auto title
      inputs,
      urls,
    };
  }
  function extractItems(payload) {
    const byId = new Map();
    const stats = { assetEntries: 0, records: 0, arrays: 0 };
    const merge = (it) => {
      const cur = byId.get(it.mediaId) || { mediaId: it.mediaId, urls: { content: [], poster: [], other: [] } };
      for (const k of Object.keys(it)) {
        if (k === 'createdSource') continue;
        if (k === 'urls') {
          cur.urls.content = uniq(cur.urls.content.concat(it.urls.content));
          cur.urls.poster = uniq(cur.urls.poster.concat(it.urls.poster));
          cur.urls.other = uniq(cur.urls.other.concat(it.urls.other));
        } else if (k === 'createdMs') {
          if (it.createdMs == null) continue;
          const incomingStrong = it.createdSource === 'entry';
          const currentStrong = cur.createdSource === 'entry';
          if (cur.createdMs == null || (incomingStrong && !currentStrong) || (incomingStrong === currentStrong && it.createdMs < cur.createdMs)) {
            cur.createdMs = it.createdMs; cur.createdSource = it.createdSource;
          }
        } else if (k === 'kind') {
          if (it.kind && (cur.kind == null || it.hasRecord)) cur.kind = it.kind;
        } else if (it[k] != null && it[k] !== '' && (cur[k] == null || cur[k] === '')) {
          cur[k] = it[k];
        }
      }
      byId.set(it.mediaId, cur);
    };
    const entries = [], records = [];
    const walk = (n, depth) => {
      if (!Array.isArray(n) || depth > 40) return;
      stats.arrays++;
      const a = readAssetEntry(n);
      if (a) { stats.assetEntries++; a.createdSource = a.createdMs != null ? 'entry' : null; a.inGrid = true; entries.push(a); }
      const r = readRecord(n);
      if (r) { stats.records++; r.createdSource = r.createdMs != null ? 'guess' : null; records.push(r); }
      for (const c of n) walk(c, depth + 1);
    };
    walk(payload, 0);
    // Which record id links to the entries' media ids? Use whichever matches more often.
    const entryMedia = new Set(entries.map((e) => e.mediaId));
    let at0 = 0, at2 = 0;
    for (const r of records) { if (entryMedia.has(r.mediaId)) at0++; if (entryMedia.has(r.altId)) at2++; }
    stats.recordIdSlot = at2 > at0 ? 2 : 0;
    for (const r of records) {
      if (stats.recordIdSlot === 2) { const t = r.mediaId; r.mediaId = r.altId; r.altId = t; }
      delete r.altId;
    }
    for (const e of entries) merge(e);
    for (const r of records) merge(r);
    const items = Array.from(byId.values());
    // With no grid entries at all (unknown listing shape), treat every item as visible.
    stats.notInGrid = 0;
    for (const it of items) {
      if (!entries.length) it.inGrid = true;
      else if (!it.inGrid) { it.inGrid = false; stats.notInGrid++; }
    }
    // What each item with no grid entry is (live 2026-11, 3,120 of them on a 10,630-record project):
    // 'upscale' a copy Flow keeps of an upscaled picture or video (no prompt, made from one picture),
    // 'edit' an earlier version of an edited picture (Flow stacks those under the newest version's tile),
    // 'reference' a picture used as an ingredient in a prompt, 'other' anything else, which we treat as
    // deleted. Earlier versions of a picture that is now in the Trash count as in the Trash too.
    const editedInto = new Map(), usedAsRef = new Set();
    for (const it of items) for (const x of it.inputs || []) {
      if (x.type === 2) { if (!editedInto.has(x.mediaId)) editedInto.set(x.mediaId, []); editedInto.get(x.mediaId).push(it); }
      else if (x.type === 1) usedAsRef.add(x.mediaId);
    }
    const editEnd = (id, seen) => { // 'live', 'trash' or null: where the edits made from this picture ended up
      if (seen.has(id)) return null;
      seen.add(id);
      let end = null;
      for (const k of editedInto.get(id) || []) {
        const e = k.inGrid ? (k.trashed ? 'trash' : 'live') : editEnd(k.mediaId, seen);
        if (e === 'live') return e;
        end = end || e;
      }
      return end;
    };
    stats.hidden = {};
    for (const it of items) {
      if (it.inGrid) continue;
      const ins = it.inputs || [];
      let h;
      if ((it.hasRecord && !it.hasPrompt && ins.length === 1 && ins[0].type == null) || /upsampler/i.test(it.model || '')) h = 'upscale';
      else if (editedInto.has(it.mediaId)) { const e = editEnd(it.mediaId, new Set()); h = e ? 'edit' : 'other'; if (e === 'trash') it.trashed = true; }
      else if (usedAsRef.has(it.mediaId)) h = 'reference';
      else h = 'other';
      it.hidden = h;
      stats.hidden[h] = (stats.hidden[h] || 0) + 1;
    }
    stats.trashed = items.filter((i) => i.trashed).length;
    stats.favorites = items.filter((i) => i.favorite).length;
    for (const it of items) {
      it.favorite = !!it.favorite;
      if (!it.kind) it.kind = kindFromUrls(it.urls.content) || 'unknown';
      if (!it.title) it.title = '';
      if (!it.prompt) it.prompt = '';
      if (!it.hasRecord) it.hasRecord = false;
    }
    return { items, stats };
  }

  function pickContentUrl(contentUrls, kind) {
    if (!contentUrls || !contentUrls.length) return null;
    if (kind === 'video') return contentUrls.find((u) => u.includes('/video/')) || null;
    if (kind === 'image') return contentUrls.find((u) => u.includes('/image/')) || null;
    return contentUrls.find((u) => u.includes('/video/')) || contentUrls.find((u) => u.includes('/image/')) || contentUrls[0];
  }

  const pad = (n) => String(n).padStart(2, '0');
  function fmtStamp(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  }
  function fmtMonth(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
  function fmtHuman(ms) {
    if (ms == null) return 'unknown date';
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function safeName(s, max) {
    return String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 60).trim().replace(/[. ]+$/g, '');
  }
  /** Base filename (no folders). pattern: 'date-title-id' | 'title-date-id' */
  function buildFileName(item, ext, pattern, tag) {
    const stamp = item.createdMs != null ? fmtStamp(item.createdMs) : 'nodate';
    const title = safeName(item.title, 60);
    const id8 = String(item.mediaId).slice(0, 8);
    const parts = pattern === 'title-date-id' ? [title, stamp, id8] : [stamp, title, id8];
    const base = parts.filter(Boolean).join(' - ');
    return `${base}${tag ? ` [${safeName(tag, 30)}]` : ''}.${ext}`;
  }
  /** The folder a save goes into when "Folder per size" is on: Upscaled2K (or Upscaled4K, Upscaled1080p...)
   *  for an upscaled copy, Original1K for an original picture and Original for an original clip. */
  function sizeFolder(item, upscaled, sizeLabel) {
    if (upscaled) return 'Upscaled' + (safeName(String(sizeLabel || ''), 12).replace(/\s+/g, '') || 'Up');
    return item && item.kind === 'video' ? 'Original' : 'Original1K';
  }
  /** Relative path under the downloads folder, for Tampermonkey mode. */
  function buildRelPath(item, fileName, opts) {
    const segs = [];
    if (opts.subfolder) segs.push(safeName(opts.subfolder, 80));
    if (opts.folderBySize) segs.push(sizeFolder(item, opts.upscaled, opts.sizeLabel));
    if (opts.folderByProject) segs.push(safeName(opts.projectTitle || (item.projectId ? item.projectId.slice(0, 8) : 'project'), 80) || 'project');
    if (opts.folderByMonth) segs.push(item.createdMs != null ? fmtMonth(item.createdMs) : 'undated');
    segs.push(fileName);
    return segs.filter(Boolean).join('/');
  }

  const EXT_BY_MIME = {
    'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'image/avif': 'avif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/wav': 'wav',
  };
  function extFromMime(mime, fallbackKind) {
    const m = String(mime || '').split(';')[0].trim().toLowerCase();
    if (EXT_BY_MIME[m]) return EXT_BY_MIME[m];
    if (m.startsWith('image/')) return m.slice(6).replace(/[^a-z0-9]/g, '') || 'img';
    if (m.startsWith('video/')) return m.slice(6).replace(/[^a-z0-9]/g, '') || 'mp4';
    return fallbackKind === 'video' ? 'mp4' : 'jpg';
  }
  function sniffExt(bytes) {
    if (!bytes || bytes.length < 12) return null;
    const b = bytes;
    if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
    if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
    if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'mp4';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
    return null;
  }
  function redact(node) {
    if (typeof node === 'string') {
      if (node.startsWith('http')) return node.split('?')[0].replace(/\/asb\/[^/]+/, '/asb/<token>').replace(/\/(image|video)\/[^/]+/, '/$1/<id>');
      if (node.length > 120) return node.slice(0, 60) + '…(' + node.length + ' chars)';
      return node;
    }
    if (Array.isArray(node)) return node.map(redact);
    return node;
  }

  /** Keyword filter: comma-separated terms OR'd, case-insensitive substring; a term wrapped in /slashes/ is a regex. */
  function compileTerms(text) {
    return String(text || '').split(',').map((s) => s.trim()).filter(Boolean).map((t) => {
      const m = t.match(/^\/(.+)\/([a-z]*)$/i);
      if (m) { try { return new RegExp(m[1], m[2].includes('i') ? m[2] : m[2] + 'i'); } catch (e) { /* fall through */ } }
      return new RegExp(escapeRe(t), 'i');
    });
  }
  /** text is one string or several (an item's title and its prompt): a term matches if it is in any of them. */
  function matchesKeywords(text, includeTerms, excludeTerms) {
    const texts = (Array.isArray(text) ? text : [text]).map((s) => String(s || ''));
    const hit = (re) => texts.some((t) => re.test(t));
    if (includeTerms.length && !includeTerms.some(hit)) return false;
    if (excludeTerms.length && excludeTerms.some(hit)) return false;
    return true;
  }

  function csvEscape(v) {
    if (v == null) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCsv(rows, columns) {
    const cols = columns || Object.keys(rows[0] || {});
    return [cols.join(',')].concat(rows.map((r) => cols.map((c) => csvEscape(r[c])).join(','))).join('\r\n') + '\r\n';
  }
  const countSince = (stamps, sinceMs) => (stamps || []).filter((t) => t >= sinceMs).length;

  /** The .txt sidecar. The prompt goes last, as a block, since it can run to many lines; the title is
   *  Flow's short auto title (the one in the file name). o: { projectTitle, qualityLabel, file, savedAt, version }. */
  function formatSidecarText(item, o) {
    const prompt = String(item.prompt || '').trim();
    const lines = [
      `Title: ${item.title || ''}`,
      `Created: ${item.createdMs != null ? new Date(item.createdMs).toISOString() : 'unknown'}`,
      `Project: ${o.projectTitle || ''} (${item.projectId || ''})`,
      `Media id: ${item.mediaId}`,
      `Kind: ${item.kind}`,
      `Model: ${item.model || ''}`,
      `Quality: ${o.qualityLabel || ''}`,
      `File: ${o.file || ''}`,
      `Saved: ${o.savedAt}`,
      `Source: Google Flow, exported by Flow Bulk Downloader ${o.version}`,
      prompt ? `Prompt:\r\n${prompt.replace(/\r?\n/g, '\r\n')}` : 'Prompt: (none: Flow keeps no prompt for this item, e.g. an upload)',
    ];
    return lines.join('\r\n') + '\r\n';
  }
  /** The .json sidecar: the item as read from Flow (its prompt included), without the signed links. */
  function formatSidecarJson(item, o) {
    const copy = Object.assign({}, item);
    delete copy.urls; delete copy.raw;
    return JSON.stringify({ item: copy, projectTitle: o.projectTitle || '', quality: o.qualityLabel, file: o.file, savedAt: o.savedAt, exporter: `Flow Bulk Downloader ${o.version}` }, null, 2);
  }
  /** Manifest rows as kept in Tampermonkey's storage: without the prompt, which can be long and the
   *  history holds up to 20,000 rows. The per-run CSV and the sidecars carry it instead. */
  function withoutPrompts(rows) { return (rows || []).map((r) => { const c = Object.assign({}, r); delete c.prompt; return c; }); }
  /** Manifest rows for an export, with the prompt filled in from the items a scan read where known. */
  function withPrompts(rows, items) {
    const byId = new Map((items || []).filter((i) => i && i.prompt).map((i) => [i.mediaId, i.prompt]));
    return (rows || []).map((r) => (r.prompt || !byId.has(r.mediaId) ? r : Object.assign({}, r, { prompt: byId.get(r.mediaId) })));
  }

  // Tampermonkey's own download settings (its Settings page, Config mode Advanced, section Downloads BETA)
  // decide whether GM_download can make folders. Its docs list the error codes; Native mode turns the
  // folder slashes into underscores, Disabled refuses every download, Browser API makes the folders once
  // the browser's downloads permission is confirmed (tampermonkey.net FAQ Q302).
  const TM_FIX = 'In Tampermonkey: Dashboard → Settings (set Config mode to Advanced if you don\'t see it) → Downloads BETA → ' +
    'Download Mode: Browser API, then click the notification it shows and Confirm the downloads permission. ' +
    'Whitelisted File Extensions must include jpg png webp mp4 txt json csv. Or set Save with → Browser download here to save without folders.';
  /** Before a Tampermonkey-mode run: a reason it would lose the folders, from GM_info.downloadMode
   *  ("native", "disabled" or "browser"), or null. null too when Tampermonkey doesn't say. */
  function tampermonkeyIssue(settings, info) {
    if (!settings || settings.downloadMode !== 'tampermonkey') return null;
    const mode = info && typeof info.downloadMode === 'string' ? info.downloadMode.toLowerCase() : '';
    const folders = !!(settings.subfolder || settings.folderBySize || settings.folderByProject || settings.folderByMonth);
    if (mode === 'disabled') return `Tampermonkey's Download Mode is Disabled, so every file would land loose in Downloads. ${TM_FIX}`;
    if (mode === 'native' && folders) return `Tampermonkey's Download Mode is Native, which can't make folders, so every file would land loose in Downloads. ${TM_FIX}`;
    return null;
  }
  // GM_download errors that come from a setting, so the next file fails the same way.
  const TM_SETTING_ERRORS = { not_enabled: 'its downloads are switched off (Download Mode: Disabled)', not_whitelisted: 'that file type isn\'t in its Whitelisted File Extensions', not_permitted: 'it hasn\'t been given the browser\'s downloads permission', not_supported: 'this browser or Tampermonkey version doesn\'t support its downloads', unavailable: 'GM_download isn\'t available to the script' };
  /** A save in Tampermonkey mode that fell back to a plain download (no folders). fellBack: { code, message }.
   *  streak: such saves in a row, this one included. stop: a setting error, or three in a row. */
  function looseSaveNote(fellBack, file, streak) {
    const code = (fellBack && fellBack.code) || '';
    const why = TM_SETTING_ERRORS[code] ? `Tampermonkey refused the download: ${TM_SETTING_ERRORS[code]} (${code})` : `Tampermonkey's download failed (${(fellBack && fellBack.message) || 'no reason given'})`;
    const stop = !!TM_SETTING_ERRORS[code] || streak >= 3;
    return { stop, text: `${why}, so ${file} was saved straight into Downloads with no folders. ${TM_FIX}` };
  }

  /** Learn mode: turn observed traffic + clicks into proposed settings. */
  function inferLearned(net, clicks) {
    const out = {};
    const byRpc = {};
    for (const s of net || []) {
      if (!s.rpcid) continue;
      const b = byRpc[s.rpcid] || (byRpc[s.rpcid] = { items: 0, content: 0, big: 0, numbers: 0, n: 0, maxSize: 0 });
      b.n++; b.items = Math.max(b.items, s.items || 0); if (s.hasContent) b.content++; if (s.hasBig) b.big++; if (s.numbersOnly) b.numbers++; b.maxSize = Math.max(b.maxSize, s.size || 0);
    }
    let listing = null;
    for (const [id, b] of Object.entries(byRpc)) if (b.items >= 3 && (!listing || b.items > byRpc[listing].items)) listing = id;
    if (listing) out.rpcListing = listing;
    let media = null;
    for (const [id, b] of Object.entries(byRpc)) if (id !== listing && b.content > 0 && b.items <= 2 && (!media || b.content > byRpc[media].content)) media = id;
    if (media) out.rpcMedia = media;
    const ups = Object.entries(byRpc).filter(([, b]) => b.big > 0).map(([id]) => id);
    if (ups.length) out.rpcUpscaleIds = ups;
    const credits = Object.entries(byRpc).filter(([, b]) => b.numbers > 0 && b.maxSize < 64).map(([id]) => id);
    if (credits.length === 1) out.rpcCredits = credits[0];
    const resRe = /(\d+)\s*([kK]|p\b)/;
    for (const c of clicks || []) {
      if (c.kind === 'menuitem' && Array.isArray(c.visibleAfter)) {
        const newItems = c.visibleAfter.filter((t) => !c.visibleBefore.includes(t));
        if (newItems.filter((t) => resRe.test(t)).length >= 2) out.downloadLabel = c.text.replace(/[▸▶›»>\s]+$/g, '').trim();
      }
      if (c.kind === 'menuitem' && resRe.test(c.text)) {
        const m = c.text.match(resRe);
        out.imageUpscale = (m[1] + m[2]).replace(/k$/i, 'K').replace(/P$/, 'p');
        const label = c.text.replace(resRe, '').replace(/[()\-–—:]/g, ' ').replace(/\s+/g, ' ').trim();
        if (label) out.upscaleLabel = label;
      }
      if (c.kind === 'button' && c.inTile && c.ariaLabel && Array.isArray(c.visibleAfter) && c.visibleAfter.length > c.visibleBefore.length) out.optionsLabel = c.ariaLabel;
    }
    return out;
  }

  /** Flow's project grid shows tiles newest first by the entry's second timestamp (gridMs;
   *  verified on a 5,500-tile project, 2026-10). Returns mediaId -> position in that order. */
  function gridRanks(items, projectId) {
    const pid = projectId ? projectId.toLowerCase() : null;
    const list = items.filter((i) => !offGrid(i) && (!pid || !i.projectId || i.projectId.toLowerCase() === pid));
    const key = (i) => (i.gridMs != null ? i.gridMs : (i.createdMs || 0));
    list.sort((a, b) => key(b) - key(a));
    return new Map(list.map((i, n) => [i.mediaId, n]));
  }
  /** Whether an item of this kind is to be upscaled: pictures and videos each have their own quality. */
  function wantsUpscale(kind, settings) {
    return kind === 'video' ? settings.videoQuality === 'upscaled' : kind === 'image' && settings.quality === 'upscaled';
  }
  /** Not drawn in the project grid: no grid entry (an earlier version of an edit, a reference image), or in the Trash. */
  function offGrid(it) { return it.inGrid === false || !!it.trashed; }
  /** Whether this item gets upscaled. Flow's upscale sizes live in the tile menu, so an item Flow
   *  doesn't show in the project grid is saved at original quality. */
  function upscalable(it, settings) { return wantsUpscale(it.kind, settings) && !offGrid(it); }
  /** An uploaded picture: its title is the file name it was uploaded with (e.g. "<hash>.jpg"), where a
   *  generated one's is Flow's short title for it. Flow's menu offers no upscaled sizes for these, so a saved original counts. */
  function isUploadedFile(it) { return /^[^\n/\\]{1,120}\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff?)$/i.test(it.title || ''); }
  function anyUpscale(settings) { return settings.quality === 'upscaled' || settings.videoQuality === 'upscaled'; }
  /** The pause after each upscale, in seconds: a random time between Pause between's two numbers. */
  function upscalePauseRange(settings) {
    const lo = Math.max(0, Number(settings.upscalePauseMinSec) || 0);
    return [lo, Math.max(lo, Number(settings.upscalePauseMaxSec) || 0)];
  }
  function upscalePauseMs(settings, rand = Math.random) { const [lo, hi] = upscalePauseRange(settings); return Math.round((lo + (hi - lo) * rand()) * 1000); }
  function upscalePauseText(settings) { const [lo, hi] = upscalePauseRange(settings); return lo === hi ? `${lo} s` : `${lo}–${hi} s`; }
  /** Rough duration of a run over these items with the current pacing, in ms. */
  function estimateRunMs(items, settings, avgUpscaleMs, avgVideoUpscaleMs) {
    const delay = Math.max(0, settings.delayMs || 0);
    const [pLo, pHi] = upscalePauseRange(settings);
    const extra = 3000 + (pLo + pHi) / 2 * 1000 + delay;
    const perUp = (avgUpscaleMs || 12000) + extra, perVideoUp = (avgVideoUpscaleMs || 45000) + extra;
    const perOrig = 1500 + delay;
    let ms = 0;
    for (const it of items) ms += !upscalable(it, settings) ? perOrig : likelyMadeAtSize(it, settings) ? perOrig + 1000 : it.kind === 'video' ? perVideoUp : perUp;
    return ms;
  }
  /** Pictures Flow made at 2K (Nano Banana 3) are about 3 MB in the listing, where a 1K one is under 1 MB.
   *  The run only knows for sure from the tile's menu; this is for the time estimates, which these
   *  pictures shouldn't eat into, since they need no upscale. */
  function likelyMadeAtSize(it, settings) { return it.kind === 'image' && sizeRank(pickUpscaleSize('image', settings)) <= 2000 && (it.sizeBytes || 0) >= 1800000; }
  // How long to wait before trying a picture again after Flow says "Upscaling failed!".
  const UPSCALE_RETRY_WAITS_SEC = [60, 300, 900];
  /** What to do after a failed upscale. streak counts the failures in a row, this one included;
   *  probing means this run is checking whether a recorded limit is over.
   *  limit: Flow said so in words, or greyed out its upscale entries. retry: wait waitMs and try
   *  the same picture again. stillRefused: the check failed, stop. giveUp: stop this run, but
   *  don't claim it was the daily limit. other: treat it as one picture's failure. */
  function upscaleFailureStep(e, streak, probing) {
    if (e && e.limit) return { step: 'limit' };
    if (e && e.defer) return { step: 'other' };
    if (e && e.refused) {
      if (probing) return { step: 'stillRefused' };
      if (streak <= UPSCALE_RETRY_WAITS_SEC.length) return { step: 'retry', waitMs: UPSCALE_RETRY_WAITS_SEC[streak - 1] * 1000 };
      return { step: 'giveUp' };
    }
    return { step: streak >= 5 ? 'giveUp' : 'other' };
  }
  /** Plans a run against the upscale limits, walking the items in run order the way runDownload
   *  does. lim: { now, perDay (0 = not known), log (times of past upscales), pausedUntil, runUps
   *  (upscales already done this run) }. Returns how long the run lasts (ms), how many upscales fit
   *  (ups) out of how many are wanted, what limits it (blocked: 'paused' | 'day', runCapped) and
   *  fullMs, the time every item would take with no limit at all. */
  function planRun(items, settings, lim, avgUpscaleMs, avgVideoUpscaleMs) {
    const perDay = lim.perDay > 0 ? lim.perDay : 0, perRun = settings.maxUpscalesPerRun > 0 ? settings.maxUpscalesPerRun : 0;
    const stopOnLimit = settings.onLimit !== 'originals';
    const origMs = 1500 + Math.max(0, settings.delayMs || 0);
    const log = (lim.log || []).filter((x) => x > lim.now - 86400000).sort((a, b) => a - b);
    let t = lim.now, head = 0, ups = 0, wanted = 0, fullMs = 0, stopped = false, runCapped = false, blockedAt = 0;
    let blocked = lim.pausedUntil > lim.now ? 'paused' : ''; // runDownload checks the pause once, at the start
    for (const it of items) {
      const ms = estimateRunMs([it], settings, avgUpscaleMs, avgVideoUpscaleMs), up = upscalable(it, settings) && !likelyMadeAtSize(it, settings);
      fullMs += ms;
      if (up) wanted++;
      if (stopped) continue;
      if (!up) { t += ms; continue; }
      if (!blocked && perDay) {
        while (head < log.length && log[head] <= t - 86400000) head++;
        if (log.length - head >= perDay) { blocked = 'day'; blockedAt = t; if (stopOnLimit) { stopped = true; continue; } }
      }
      if (blocked) { if (!stopOnLimit) t += origMs; continue; } // saved at original meanwhile, or deferred
      if (perRun && (lim.runUps || 0) + ups >= perRun) { runCapped = true; continue; }
      t += ms; ups++; log.push(t);
    }
    return { ms: t - lim.now, endAt: t, fullMs, wanted, ups, blocked, blockedAt, stopped, runCapped };
  }
  /** Whether this item is already saved at the quality settings ask for; returns the history entry. */
  function savedEntry(it, settings, done) {
    const wantUp = upscalable(it, settings);
    const orig = done[doneKey(it.mediaId, false)];
    const saved = done[doneKey(it.mediaId, wantUp, wantUp && pickUpscaleSize(it.kind || 'unknown', settings))];
    return saved || (wantUp && orig && (orig.noUpscale || isUploadedFile(it)) ? orig : null);
  }
  /** Everything the folder bar counts: dates, keywords, favorites and ticks narrow a run, not the folder, and the Trash stays out. */
  function folderItems(items, settings) {
    const whole = Object.assign({}, settings, { includeTrash: false, keywordInclude: '', keywordExclude: '', modelFilter: '', favoritesOnly: false });
    return filterItems(items, whole, { ignoreDone: true, ignoreDates: true }).keep;
  }
  function countSaved(items, settings, done) { return items.reduce((n, it) => n + (savedEntry(it, settings, done) ? 1 : 0), 0); }
  /** The resolution named on the folder bar. */
  function folderQualityLabel(settings) {
    return [settings.images && (wantsUpscale('image', settings) ? pickUpscaleSize('image', settings) : '1K'),
      settings.videos && (wantsUpscale('video', settings) ? pickUpscaleSize('video', settings) : '720p')].filter(Boolean).join(' + ');
  }
  const barCount = (k) => k.toLocaleString('en-US');
  /** A bar's percent; it only says 100 when the bar is really full. */
  function barPct(frac) {
    const f = Math.max(0, Math.min(1, frac || 0)), p = Math.round(f * 100);
    return p === 100 && f < 1 ? 99 : p;
  }
  function makeBar(unit, name, mini, done, goal, nums, frac) { return { unit, name, mini, done, goal, nums, frac: frac != null ? frac : (goal > 0 ? Math.min(1, done / goal) : 0) }; }
  /** The top bar. While the upscale limit (or Max per run) will end the upscaling, it runs from 0 to
   *  where that's expected; otherwise it's the items this run was given. plan is planRun for the
   *  items still to do. o: { plan, runUps, probing, limitUnknown, coversFolder }. hidden: the run
   *  is simply the rest of the folder and nothing can cut it short, so the folder bar says it all. */
  function runBarInfo(i, n, o) {
    const plan = o.plan || {}, runUps = o.runUps || 0;
    if (o.probing) return makeBar('check', 'This run · trying one upscale to check the limit', 'Run', 0, 0, '');
    if (plan.stopped || plan.runCapped) {
      if (!plan.ups) return makeBar('limit', `This run · at ${plan.stopped ? 'the expected limit' : 'your Max per run'}`, 'Run', runUps, runUps, `${barCount(runUps)} upscale${runUps === 1 ? '' : 's'}`, runUps ? 1 : 0);
      const goal = runUps + plan.ups;
      return makeBar('limit', `This run · until ${plan.stopped ? 'the upscale limit' : 'your Max per run'}`, 'Run', runUps, goal, `${barCount(runUps)} / ${barCount(goal)} upscales`);
    }
    const unknown = !!o.limitUnknown && plan.wanted > 0;
    const bar = makeBar('items', `This run${unknown ? ' · limit not known yet' : ''}`, 'Run', i, n, `${barCount(i)} / ${barCount(n)}`);
    bar.hidden = !!o.coversFolder && !unknown;
    return bar;
  }
  /** The top bar once the run is over. */
  function finalRunBar(bar, upscales, handled, n, reachedEnd) {
    if (bar && bar.unit === 'limit') { const goal = Math.max(bar.goal, upscales); return makeBar('limit', bar.name, 'Run', upscales, goal, goal ? `${barCount(upscales)} / ${barCount(goal)} upscales` : `${barCount(upscales)} upscales`); }
    const done = reachedEnd ? n : handled, out = makeBar('items', 'This run', 'Run', done, n, `${barCount(done)} / ${barCount(n)}`);
    out.hidden = !!(bar && bar.hidden);
    return out;
  }
  /** The folder bar; null when there's nothing to measure. */
  function folderBarInfo(f) {
    if (!f || !f.total) return null;
    return makeBar('folder', `${f.projects > 1 ? `${barCount(f.projects)} folders` : 'Folder'}${f.label ? ` · ${f.label}` : ''}`, 'Folder', f.saved, f.total, `${barCount(f.saved)} / ${barCount(f.total)} saved`);
  }
  function fmtDuration(ms) {
    const min = Math.round(Math.max(0, ms) / 60000);
    if (min < 1) return 'under a minute';
    if (min < 60) return `${min} min`;
    return `${Math.floor(min / 60)} h ${min % 60} min`;
  }
  /** The scan's time estimate in words, from planRun. lim.perDay and lim.perDayFrom say what the
   *  daily upscale limit is and where that number comes from. */
  function describePlan(p, settings, lim) {
    const n = (k) => k.toLocaleString('en-US');
    const at = (ms) => (new Date(ms).toDateString() === new Date(lim.now).toDateString() ? fmtHuman(ms).slice(11) : fmtHuman(ms));
    const approx = (ms) => { const d = fmtDuration(ms); return d === 'under a minute' ? d : '≈' + d; };
    const runs = `${approx(p.ms)}, until about ${at(p.endAt)}`;
    if (!p.wanted) return `The run takes ${runs}.`;
    const rest = p.wanted - p.ups;
    const perDay = lim.perDay > 0 ? `${n(lim.perDay)} a day${lim.perDayFrom ? `, ${lim.perDayFrom}` : ''}` : '';
    const days = lim.perDay > 0 ? ` That leaves ${n(rest)} for later, about ${n(Math.ceil(rest / lim.perDay))} more day${Math.ceil(rest / lim.perDay) === 1 ? '' : 's'} at ${n(lim.perDay)} a day.` : ` That leaves ${n(rest)} for later runs.`;
    const all = ` Upscaling all ${n(p.wanted)} would take ${approx(p.fullMs)} of running with no limit.`;
    const stop = settings.onLimit !== 'originals';
    if (p.blocked === 'paused') return `A limit was recorded, so upscaling is paused until ${fmtHuman(lim.pausedUntil)}. Download tries one upscale first: if it works, the pause ends and the run carries on. If Flow refuses, the ${n(p.wanted)} to upscale are ${stop ? 'skipped' : 'saved at original quality meanwhile'} and the run takes ${runs}.${all}`;
    if (p.stopped) return `The daily upscale limit (${perDay}) stops this run after about ${n(p.ups)} upscales: ${runs}.${all}${days}`;
    if (p.blocked === 'day') return `About ${n(p.ups)} get upscaled before the daily limit (${perDay}); the rest are saved at original quality meanwhile. The run takes ${runs}.${all}${days}`;
    if (p.runCapped) return `Max per run (${n(settings.maxUpscalesPerRun)}) upscales ${n(p.ups)} of ${n(p.wanted)} this run: ${runs}.${all}${days}`;
    return `The run takes ${runs}` + (perDay ? `, within the daily upscale limit (${perDay}).`
      : `. Flow's daily upscale limit isn't known yet, so it may stop sooner. The script learns the limit the first time Flow stops a run, or set Options → Upscaling → Daily cap.`);
  }
  function describeMatches(items, settings) {
    if (!items.length) return 'Nothing matches';
    const vids = items.filter((i) => i.kind === 'video').length, pics = items.length - vids;
    const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    if (anyUpscale(settings)) {
      const how = (kind, size) => (wantsUpscale(kind, settings) ? `would be upscaled to ${size}` : 'saved at original quality');
      // items Flow's grid doesn't show can't be upscaled (see upscalable)
      const hidden = items.filter((i) => offGrid(i) && wantsUpscale(i.kind, settings)).length;
      const hp = items.filter((i) => offGrid(i) && i.kind === 'image' && wantsUpscale(i.kind, settings)).length, hv = hidden - hp;
      return [pics - hp ? `${n(pics - hp, 'picture')} ${how('image', settings.imageUpscale)}` : '', vids - hv ? `${n(vids - hv, 'video')} ${how('video', settings.videoUpscale)}` : '',
        hidden ? `${n(hidden, hv ? 'item' : 'picture')} not in the grid saved at original quality` : ''].filter(Boolean).join(', ');
    }
    return `${[pics ? n(pics, 'picture') : '', vids ? n(vids, 'video') : ''].filter(Boolean).join(' and ')} would be downloaded`;
  }

  /** A small thumbnail for the picker: Flow's poster URLs take a size after "=" (=s0 is full size). */
  function thumbUrl(item) {
    const u = ((item.urls && item.urls.poster) || []).find((x) => /googleusercontent\.com\/asb\//.test(x));
    return u ? u.split('=')[0] + '=s96' : '';
  }

  /** Deferred items by reason, most common first: [{ reason, n }]. */
  function groupDeferred(list) {
    const m = new Map();
    for (const d of list) m.set(d.reason, (m.get(d.reason) || 0) + 1);
    return [...m].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n);
  }

  /** The history key for an item at the quality a run would save it at. */
  function markKey(it, settings) {
    const up = upscalable(it, settings);
    return doneKey(it.mediaId, up, up && pickUpscaleSize(it.kind, settings));
  }
  /** What the history says about an item at that quality: 'saved', 'marked' (by hand),
   *  'original' (only the original is saved; it still waits for upscaling) or ''. */
  function markState(it, settings, done) {
    const e = done[markKey(it, settings)];
    if (e) return e.manual ? 'marked' : 'saved';
    return upscalable(it, settings) && done[doneKey(it.mediaId, false)] ? 'original' : '';
  }

  // "Last saved" spots: per project, the newest picture a run really saved with nothing left unsaved
  // before it, kept per kind and quality ({ [projectId]: { 'image': …, 'image|up': …, 'video|up': … } }).
  // Hand marks never move a spot, and neither do items outside the grid, which have no place in the order,
  // nor a test run, nor a run narrowed by filters (narrowsRun), which leaves the rest unsaved in between.
  /** Whether a run's filters take only some of the pictures between its dates: Favorites only, Prompt contains
   *  or but not, Model contains. What they leave out stays unsaved in between the run's saves, so such a run
   *  never moves a spot. (A From is the start on purpose; unticked items hold the spot instead.) */
  function narrowsRun(settings) {
    return !!settings.favoritesOnly || !!settings.modelFilter || compileTerms(settings.keywordInclude).length > 0 || compileTerms(settings.keywordExclude).length > 0;
  }
  /** Which spot an item belongs to at the quality a run would save it at. */
  function spotKey(it, settings) { return (it.kind || 'image') + markKey(it, settings).slice(it.mediaId.length); }
  function spotFor(spots, it, settings) {
    const p = spots[String(it.projectId || '').toLowerCase()], s = p && p[spotKey(it, settings)];
    return s ? s.createdMs : null;
  }
  /** Notes an item this run didn't save; the spot stops before it, so the next run tries it again. */
  function holdSpot(held, it, settings) {
    if (offGrid(it) || it.createdMs == null || !it.projectId) return;
    const k = it.projectId.toLowerCase() + spotKey(it, settings), h = held.get(k);
    if (h == null || it.createdMs < h) held.set(k, it.createdMs);
  }
  /** Moves the spot up to a saved item. Returns whether it moved. */
  function advanceSpot(spots, it, settings, held, at) {
    if (offGrid(it) || it.createdMs == null || !it.projectId) return false;
    const pid = it.projectId.toLowerCase(), k = spotKey(it, settings), h = held.get(pid + k);
    if (h != null && it.createdMs >= h) return false;
    const p = spots[pid] || (spots[pid] = {});
    if (p[k] && p[k].createdMs > it.createdMs) return false;
    p[k] = { createdMs: it.createdMs, at };
    return true;
  }
  /** After a run saves an item. Only a save at the quality the run was after moves the spot; an original
   *  saved instead of a 2K holds it. A test run or one narrowed by filters never moves it.
   *  o: { savedKey (the doneKey it was recorded under), noUpscale, test, at }. Returns whether it moved:
   *  the manifest row of a save that didn't says noSpot, so seedSpots never takes a spot from it. */
  function spotAfterSave(spots, held, it, settings, o) {
    if (!o.noUpscale && o.savedKey !== markKey(it, settings)) { holdSpot(held, it, settings); return false; }
    if (o.test || narrowsRun(settings)) return false;
    return advanceSpot(spots, it, settings, held, o.at);
  }
  /** Items taken out of the history have to be offered again, so the spot moves back to them. */
  function rewindSpots(spots, items, settings) {
    for (const it of items) {
      const p = spots[String(it.projectId || '').toLowerCase()], s = p && p[spotKey(it, settings)];
      if (s && !offGrid(it) && it.createdMs != null && it.createdMs < s.createdMs) s.createdMs = it.createdMs;
    }
  }
  /** Fills in spots a project doesn't have yet from the newest real save at each quality in the manifest:
   *  history from before 0.3.18, or from an old backup. Uploads don't count (2K runs save those at original),
   *  nor do entries no longer in the history, nor saves that didn't move the spot when they were made (rows
   *  that say noSpot: a test run, a filtered run, or one held by a failed, deferred or unticked picture; and
   *  0.3.24's Favorites only rows, which say favoritesOnly). */
  function seedSpots(spots, items, manifest, done) {
    const byId = new Map(items.map((i) => [i.mediaId, i])), best = new Map();
    for (const r of manifest) {
      const it = byId.get(r.mediaId);
      if (!it || !it.projectId || offGrid(it) || isUploadedFile(it) || it.createdMs == null || r.noSpot || r.favoritesOnly || !/^saved/.test(r.status || '')) continue;
      const up = /upscaled/i.test(r.quality || ''), key = doneKey(it.mediaId, up, up && String(r.quality).split(' ')[0]), e = done[key];
      if (!e || e.manual) continue;
      const pid = it.projectId.toLowerCase(), k = it.kind + key.slice(it.mediaId.length);
      if (spots[pid] && spots[pid][k]) continue;
      const cur = best.get(pid + k);
      if (!cur || r.savedAt > cur.savedAt) best.set(pid + k, { pid, k, savedAt: r.savedAt, createdMs: it.createdMs });
    }
    for (const b of best.values()) (spots[b.pid] || (spots[b.pid] = {}))[b.k] = { createdMs: b.createdMs, at: Date.parse(b.savedAt) || 0 };
    return best.size > 0;
  }
  /** "Original 2026-10-29 00:03 · 2K 2026-10-08 04:01" for a project's spots. */
  function describeSpots(p, settings) {
    const label = (k) => {
      const [kind, q] = k.split('|'), video = kind === 'video';
      const name = !q ? 'Original' : q === 'up' ? (video ? settings.videoUpscale : settings.imageUpscale) || (video ? '1080p' : '2K') : q.replace(/^up:/, '').toUpperCase();
      return (video ? 'Video ' : '') + name;
    };
    return Object.keys(p || {}).sort().map((k) => `${label(k)} ${fmtHuman(p[k].createdMs)}`).join(' · ');
  }
  /** How long a run's lock counts after its last heartbeat (every 10 s). Chrome slows timers in a tab
   *  hidden for a while to about once a minute, so this allows for that; a closed tab frees it then. */
  const RUN_LOCK_STALE_MS = 150000;
  /** Whether another tab's run lock should stop this tab starting a run. */
  function runLockBlocks(lock, myId, now) { return !!(lock && lock.id && lock.id !== myId && now - (lock.at || 0) < RUN_LOCK_STALE_MS); }
  /** 2000 for "2K", 1080 for "1080p", 0 when the text names no size. */
  function sizeRank(t) { const m = String(t || '').match(/(\d+)\s*(k|p)\b/i); if (!m) return 0; const n = parseInt(m[1], 10); return m[2].toLowerCase() === 'k' ? n * 1000 : n; }
  /** Reads Flow's Download submenu, entries [{ text, disabled }], for the size wanted. native: the index of
   *  an original-size entry already at that size or more (newer models make 2K pictures, and Flow then
   *  offers "2K Original size (2K)" with only 4K and 8K as upscales), else -1. limitGreyed: the greyed-out
   *  upscale entries at or below that size, which is how Flow can show its daily limit; bigger sizes
   *  greyed out are only locked on the plan, never the limit. */
  function readSizeMenu(entries, wantSize, upscaleLabel) {
    let labelRe; try { labelRe = new RegExp(escapeRe(upscaleLabel || 'upscal'), 'i'); } catch (e) { labelRe = /upscal/i; }
    const want = sizeRank(wantSize);
    const native = entries.findIndex((e) => !e.disabled && !/gif/i.test(e.text) && !labelRe.test(e.text) && want > 0 && sizeRank(e.text) >= want);
    const limitGreyed = entries.filter((e) => e.disabled && labelRe.test(e.text) && !/gif/i.test(e.text) && sizeRank(e.text) <= want).map((e) => e.text);
    return { native, limitGreyed };
  }

  const helpers = {
    isUuid, epochMs, tsPairMs, guessCreatedMs, parseBatchResponse, extractItems, readAssetEntry, readRecord,
    pickContentUrl, buildFileName, buildRelPath, safeName, extFromMime, sniffExt, collectUrls, splitUrls, redact, scanJsonEnd,
    detectModel, promptText, compileTerms, matchesKeywords, csvEscape, toCsv, countSince, inferLearned, fmtMonth,
    formatSidecarText, formatSidecarJson, withoutPrompts, withPrompts, tampermonkeyIssue, looseSaveNote,
    savedEntry, folderItems, countSaved, folderQualityLabel, barPct, runBarInfo, finalRunBar, folderBarInfo,
    gridRanks, estimateRunMs, upscalePauseMs, upscalePauseText, upscaleFailureStep, planRun, describePlan, fmtDuration, describeMatches, wantsUpscale, upscalable, offGrid, isUploadedFile, anyUpscale, pickUpscaleSize, doneKey, thumbUrl,
    groupDeferred, markKey, markState, sizeRank, readSizeMenu, runLockBlocks, filterItems, skipSummary, narrowsRun, spotKey, spotFor, holdSpot, advanceSpot, spotAfterSave, rewindSpots, seedSpots, describeSpots,
  };
  if (IS_NODE) { module.exports = helpers; return; }

  // ---------------------------------------------------------------------------
  // Browser side: storage, transport, Flow operations
  // ---------------------------------------------------------------------------

  const store = {
    get(k, d) { try { const v = GM_getValue(k); return v === undefined ? d : v; } catch (e) { return d; } },
    set(k, v) { try { GM_setValue(k, v); } catch (e) { /* ignore */ } },
  };

  const DEFAULT_SETTINGS = {
    // what
    sinceLocal: '', untilLocal: '', images: true, videos: false, includeUndated: false, skipDone: true, fromLastSaved: true,
    keywordInclude: '', keywordExclude: '', modelFilter: '', excludeUploads: false, includeEditVersions: false, includeReferences: false, includeTrash: false,
    favoritesOnly: false,
    // quality
    quality: 'original', imageUpscale: '2K', videoQuality: 'original', videoUpscale: '1080p', upscaleLabel: 'Upscal', fallbackOriginal: false, upscaleTimeoutSec: 120,
    upscalePauseMinSec: 3, upscalePauseMaxSec: 5, maxUpscalesPerRun: 0, dailyUpscaleCap: 0, onLimit: 'stop', limitPauseHours: 24,
    // projects
    scope: 'current', selectedProjects: [], extraProjects: '',
    // saving
    downloadMode: 'browser', subfolder: 'Flow Export', folderBySize: false, folderByProject: true, folderByMonth: false, namePattern: 'date-title-id',
    sidecar: 'none', manifestPerRun: true, allowPosterFallback: false, delayMs: 400,
    // automation
    autoMinutes: 0, runOnLoadHours: 0, autoProjectId: '', notify: true, showFab: true,
    // learn / advanced
    learnMode: false, rpcListing: 'Zzl0ze', rpcListingAlt: 'ngNC2', rpcMedia: 'as29s', rpcCredits: 'nzlxg',
    rpcUpscaleIds: 'SPrCad,p0UkFb', downloadLabel: 'Download', optionsLabel: 'option|more|menu|opcion|más|mehr|plus|autres|altro|mais',
  };

  /** History key: the original, the standard upscale (2K / 1080p, key "|up" as before 0.3.10) and
   *  any other size such as 4K ("|up:4k") are each tracked on their own. */
  function doneKey(mediaId, upscaled, size) {
    if (!upscaled) return mediaId;
    const s = String(size || '').replace(/\s+/g, '').toLowerCase();
    return !s || s === '2k' || s === '1080p' ? `${mediaId}|up` : `${mediaId}|up:${s}`;
  }
  function loadSettings() {
    const saved = store.get('fbd.settings', {}), s = Object.assign({}, DEFAULT_SETTINGS, saved);
    // 0.3.17 split "Include pictures not shown in the project grid" into earlier edit versions and references
    if (saved.includeNotInGrid && saved.includeEditVersions == null) { s.includeEditVersions = true; s.includeReferences = true; }
    delete s.includeNotInGrid;
    // 0.3.25 made the flat pause after each upscale (default 8 s) a random one, 3 to 5 s
    delete s.upscalePauseSec;
    return s;
  }
  function saveSettings(s) { store.set('fbd.settings', s); }
  function loadDone() { return store.get('fbd.done', {}); }
  function saveDone(d) { store.set('fbd.done', d); }
  /** Records one save on top of what's stored now, so a save another tab made meanwhile isn't overwritten. */
  function recordDone(done, k, entry) {
    const fresh = loadDone(); fresh[k] = entry; saveDone(fresh);
    for (const x in fresh) if (!(x in done)) done[x] = fresh[x];
    done[k] = entry;
  }
  // One run at a time across tabs: two runs overwrite each other's history and share Flow's upscale limit.
  const TAB_ID = Math.random().toString(36).slice(2, 10);
  const RUN_LOCK_KEY = 'fbd.runLock';
  const takeRunLock = () => store.set(RUN_LOCK_KEY, { id: TAB_ID, at: Date.now() });
  const dropRunLock = () => { const l = store.get(RUN_LOCK_KEY, null); if (l && l.id === TAB_ID) store.set(RUN_LOCK_KEY, null); };
  function loadSpots() { return store.get('fbd.spots', {}); }
  function saveSpots(s) { store.set('fbd.spots', s); }
  function loadProjects() { return store.get('fbd.projects', {}); }
  function saveProjects(p) { store.set('fbd.projects', p); }
  function loadManifest() { return store.get('fbd.manifest', []); }
  function saveManifest(m) { if (m.length > 20000) m.splice(0, m.length - 20000); store.set('fbd.manifest', m); }
  function loadUpscaleLog() { return store.get('fbd.upscaleLog', []); }
  function saveUpscaleLog(l) { store.set('fbd.upscaleLog', l.filter((t) => Date.now() - t < 8 * 86400000)); }
  function loadLearned() { return store.get('fbd.learned', {}); }
  function saveLearned(l) { store.set('fbd.learned', l); }

  function currentProjectId() {
    const m = location.pathname.match(/\/project\/([0-9a-f-]{36})/i);
    return m ? m[1].toLowerCase() : null;
  }
  function projectTitleFor(pid) {
    const p = loadProjects()[String(pid || '').toLowerCase()];
    if (p && p.title) return p.title;
    if (pid && currentProjectId() === pid.toLowerCase()) {
      const t = safeName((document.title || '').replace(/^\s*Google Flow\s*[-–—|:]?\s*/i, '').replace(/\s*[-–—|:]?\s*Google Flow\s*$/i, ''), 80);
      if (t) return t;
    }
    return pid ? pid.slice(0, 8) : '';
  }

  function getWiz() {
    const wiz = PAGE.WIZ_global_data || {};
    let at = wiz.SNlM0e, sid = wiz.FdrFJe, bl = wiz.cfb2h;
    if (!at) {
      const html = document.documentElement.innerHTML;
      const g = (re) => { const m = html.match(re); return m ? m[1] : undefined; };
      at = g(/"SNlM0e":"([^"]+)"/); sid = sid || g(/"FdrFJe":"([^"]+)"/); bl = bl || g(/"cfb2h":"([^"]+)"/);
    }
    return { at, sid: sid != null ? String(sid) : '', bl: bl || '' };
  }
  function observedBatchUrls() {
    try { return performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.includes('/data/batchexecute')); } catch (e) { return []; }
  }
  function candidateBatchPaths() {
    const m = location.pathname.match(/^\/u\/\d+/);
    const prefix = m ? m[0] : '';
    const paths = [];
    const seen = observedBatchUrls();
    if (seen.length) { try { paths.push(new URL(seen[seen.length - 1]).pathname); } catch (e) { /* ignore */ } }
    paths.push(prefix + '/_/AiSandboxAngularFrontend/data/batchexecute');
    paths.push(prefix + '/_/FlowUi/data/batchexecute');
    if (prefix) paths.push('/_/AiSandboxAngularFrontend/data/batchexecute');
    return uniq(paths);
  }
  function observedHl() {
    const seen = observedBatchUrls();
    for (let i = seen.length - 1; i >= 0; i--) {
      try { const hl = new URL(seen[i]).searchParams.get('hl'); if (hl) return hl; } catch (e) { /* ignore */ }
    }
    return (document.documentElement.lang || navigator.language || 'en').split('-')[0];
  }

  let workingBatchPath = null;
  const pageFetch = (u, o) => (typeof PAGE.fetch === 'function' ? PAGE.fetch.call(PAGE, u, o) : fetch(u, o));

  async function rpc(rpcid, inner) {
    const { at, sid, bl } = getWiz();
    if (!at) throw new Error('No session token on this page (not signed in, or page still loading). Reload the Flow tab and try again.');
    const paths = workingBatchPath ? [workingBatchPath].concat(candidateBatchPaths().filter((p) => p !== workingBatchPath)) : candidateBatchPaths();
    const hl = observedHl();
    const freq = JSON.stringify([[[rpcid, JSON.stringify(inner), null, 'generic']]]);
    let lastErr = null;
    for (const path of paths) {
      const reqid = Math.floor(Math.random() * 900000) + 100000;
      const url = `${path}?rpcids=${encodeURIComponent(rpcid)}&source-path=${encodeURIComponent(location.pathname || '/')}` +
        `&bl=${encodeURIComponent(bl)}&f.sid=${encodeURIComponent(sid)}&hl=${encodeURIComponent(hl)}&_reqid=${reqid}&rt=c`;
      let resp, text;
      try {
        resp = await pageFetch(url, {
          method: 'POST', credentials: 'include',
          headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'x-same-domain': '1' },
          body: new URLSearchParams({ 'f.req': freq, at }).toString(),
        });
        text = await resp.text();
      } catch (e) { lastErr = e; continue; }
      if (resp.status === 404) { lastErr = new Error(`404 at ${path}`); continue; }
      if (text.trimStart().startsWith('<')) throw new Error(`Flow answered with an HTML page (HTTP ${resp.status}). You are probably signed out — reload the tab.`);
      const frames = parseBatchResponse(text);
      const mine = frames.filter((f) => f.rpcid === rpcid);
      if (!mine.length) { lastErr = new Error(`No ${rpcid} frame in response (HTTP ${resp.status}, ${text.length} bytes)`); continue; }
      workingBatchPath = path;
      const ok = mine.find((f) => f.payload != null);
      if (ok) return ok.payload;
      const err = mine.find((f) => f.error);
      throw new Error(`${rpcid} returned an error: ${JSON.stringify(err && err.error).slice(0, 400)}`);
    }
    throw lastErr || new Error('batchexecute call failed');
  }

  async function listProjectMedia(projectId, settings, log) {
    let items = [], stats = null, raw = null, source = null;
    try {
      raw = await rpc(settings.rpcListing, [`projects/${projectId}`, null, null, null, [1]]);
      const r = extractItems(raw); items = r.items; stats = r.stats; source = settings.rpcListing;
    } catch (e) { log(`  ${settings.rpcListing} failed: ${e.message}`); }
    if (!items.length && settings.rpcListingAlt) {
      try {
        const raw2 = await rpc(settings.rpcListingAlt, [`tools/PINHOLE/projects/${projectId}`]);
        const r = extractItems(raw2); if (r.items.length) { items = r.items; stats = r.stats; raw = raw2; source = settings.rpcListingAlt; }
      } catch (e) { log(`  ${settings.rpcListingAlt} failed: ${e.message}`); }
    }
    for (const it of items) if (!it.projectId) it.projectId = projectId;
    return { items, stats, raw, source };
  }
  async function resolveUrls(mediaId, settings) {
    const payload = await rpc(settings.rpcMedia, [mediaId]);
    return splitUrls(collectUrls(payload));
  }
  async function fetchCredits(settings) {
    const payload = await rpc(settings.rpcCredits, []);
    const credits = Array.isArray(payload) && typeof payload[0] === 'number' ? payload[0] : null;
    const tierCode = Array.isArray(payload) && typeof payload[1] === 'number' ? payload[1] : null;
    return { credits, tier: tierCode != null ? (TIER_NAMES[tierCode] || `tier ${tierCode}`) : null, raw: redact(payload) };
  }

  function discoverProjectsFromDom() {
    const found = loadProjects();
    const now = Date.now();
    for (const a of Array.from(document.querySelectorAll('a[href*="/project/"]'))) {
      const m = (a.getAttribute('href') || '').match(/\/project\/([0-9a-f-]{36})/i);
      if (!m) continue;
      const id = m[1].toLowerCase();
      const text = safeName(a.textContent, 80);
      const prev = found[id] || {};
      found[id] = { id, title: text && !/^https?:/.test(text) ? text : (prev.title || ''), lastSeen: now };
    }
    const cur = currentProjectId();
    if (cur) {
      const t = safeName((document.title || '').replace(/^\s*Google Flow\s*[-–—|:]?\s*/i, '').replace(/\s*[-–—|:]?\s*Google Flow\s*$/i, ''), 80);
      const prev = found[cur] || {};
      found[cur] = { id: cur, title: t || prev.title || '', lastSeen: now };
    }
    saveProjects(found);
    return found;
  }
  function parseExtraProjects(text) {
    const ids = [];
    for (const m of String(text || '').matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)) ids.push(m[0].toLowerCase());
    return uniq(ids);
  }

  // ---------------------------------------------------------------------------
  // Saving files
  // ---------------------------------------------------------------------------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let stopFlag = false;
  // Live "what is it doing now" line under the panel buttons; mountUI() replaces this no-op.
  // opts.untilMs shows a countdown instead of the time spent so far.
  let activity = () => {};
  const AVG_UP_KEY = 'fbd.avgUpscaleMs';
  const AVG_UP_VIDEO_KEY = 'fbd.avgVideoUpscaleMs';
  async function pacedSleep(ms) { const end = Date.now() + ms; while (Date.now() < end && !stopFlag) await sleep(Math.min(250, end - Date.now())); }

  // Flow only draws its grid while the tab is visible and Chrome throttles hidden tabs, so an
  // upscaled run waits for the tab to come back instead of deferring every picture.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') hiddenAt = Date.now(); });
  const tabHidden = () => document.visibilityState === 'hidden';
  async function waitForVisibleTab(log) {
    if (!tabHidden() || stopFlag) return;
    log('⏸ Paused: the Flow tab is hidden. Switch back to it and the run carries on.');
    activity('⏸ Paused: the Flow tab is hidden. Switch back to it to continue.');
    const t0 = Date.now();
    await new Promise((res) => {
      const check = () => {
        if (tabHidden() && !stopFlag) return;
        document.removeEventListener('visibilitychange', check); clearInterval(iv); res();
      };
      const iv = setInterval(check, 1000);
      document.addEventListener('visibilitychange', check);
    });
    if (stopFlag) return;
    const secs = Math.round((Date.now() - t0) / 1000);
    log(`▶ Resumed (paused ${secs < 120 ? secs + ' s' : Math.round(secs / 60) + ' min'}).`);
    await sleep(1500); // let Flow redraw the grid
  }

  function gmFetchBlob(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'blob', timeout: 600000,
        headers: { 'Referer': location.origin + '/' },
        onload: (r) => {
          if (r.status >= 200 && r.status < 300) resolve({ blob: r.response, headers: r.responseHeaders || '', finalUrl: r.finalUrl });
          else reject(new Error(`HTTP ${r.status}`));
        },
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }
  function saveViaAnchor(blob, name) {
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl; a.download = name; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 120000);
  }
  /** Save a blob. `relPath` may contain folders; they are used only in Tampermonkey mode. Returns {how, path},
   *  plus fellBack: {code, message} when Tampermonkey mode had to save it as a plain download (no folders). */
  async function saveBlob(blob, relPath, settings) {
    const baseName = relPath.split('/').pop();
    const plain = async (how, fellBack) => {
      saveViaAnchor(blob, baseName);
      await pacedSleep(Math.min(10000, 600 + blob.size / 3e6 * 1000)); // no completion callback for plain downloads
      return fellBack ? { how, path: baseName, fellBack } : { how, path: baseName };
    };
    if (settings.downloadMode === 'tampermonkey' && typeof GM_download !== 'function') {
      return plain('browser (fallback: GM_download unavailable)', { code: 'unavailable', message: 'GM_download is not available' });
    }
    if (settings.downloadMode === 'tampermonkey') {
      const objUrl = URL.createObjectURL(blob);
      try {
        await new Promise((resolve, reject) => {
          GM_download({
            url: objUrl, name: relPath, saveAs: false,
            onload: resolve,
            onerror: (e) => reject(Object.assign(new Error('GM_download: ' + (e && (e.error + (e.details ? ' ' + JSON.stringify(e.details) : '')) || 'failed')), { code: (e && e.error) || '' })),
            ontimeout: () => reject(Object.assign(new Error('GM_download timeout'), { code: 'timeout' })),
          });
        });
        return { how: 'tampermonkey', path: relPath };
      } catch (e) {
        // Nothing is lost: the file is saved as a plain download, and the run says so (see looseSaveNote).
        return plain('browser (fallback: ' + e.message + ')', { code: e.code || '', message: e.message });
      } finally {
        setTimeout(() => URL.revokeObjectURL(objUrl), 120000);
      }
    }
    return plain('browser');
  }
  async function saveText(text, relPath, settings, mime) {
    return saveBlob(new Blob([text], { type: mime || 'text/plain;charset=utf-8' }), relPath, settings);
  }

  function pathOptsFor(item, settings, upscaled, sizeLabel) {
    return { subfolder: settings.subfolder, folderBySize: settings.folderBySize, upscaled: !!upscaled, sizeLabel: sizeLabel || '',
      folderByProject: settings.folderByProject, folderByMonth: settings.folderByMonth, projectTitle: projectTitleFor(item.projectId) };
  }
  const sidecarInfo = (item, result) => ({ projectTitle: projectTitleFor(item.projectId), qualityLabel: result.qualityLabel, file: result.path || result.name, savedAt: new Date().toISOString(), version: VERSION });
  /** Writes the .txt or .json next to the file, in either Save with mode. Returns saveBlob's result, or null. */
  async function writeSidecar(item, result, settings) {
    if (!settings.sidecar || settings.sidecar === 'none' || result.flowNamed) return null;
    const base = (result.path || result.name).replace(/\.[a-z0-9]+$/i, '');
    if (settings.sidecar === 'json') return saveText(formatSidecarJson(item, sidecarInfo(item, result)), base + '.json', settings, 'application/json');
    return saveText(formatSidecarText(item, sidecarInfo(item, result)), base + '.txt', settings);
  }

  /** as: { size: '2K', label } when Flow's menu says the original is already that size: the file then
   *  goes with that size's saves, and a picture that decodes smaller than that is refused, not saved. */
  async function downloadItem(item, settings, log, as) {
    let urls = item.urls;
    try {
      const fresh = await resolveUrls(item.mediaId, settings);
      urls = { content: uniq(fresh.content.concat(item.urls.content)), poster: uniq(fresh.poster.concat(item.urls.poster)), other: uniq(fresh.other.concat(item.urls.other)) };
      if (!item.kind || item.kind === 'unknown') item.kind = kindFromUrls(fresh.content) || item.kind;
    } catch (e) {
      log(`  ${settings.rpcMedia} failed for ${item.mediaId.slice(0, 8)}: ${e.message} (trying URLs from the listing)`);
    }
    let url = pickContentUrl(urls.content, item.kind);
    let viaPoster = false;
    if (!url && settings.allowPosterFallback && urls.poster.length) { url = urls.poster[0].split('=')[0] + '=s0'; viaPoster = true; }
    if (!url) throw new Error('no download URL available (enable "preview-quality fallback" to save a thumbnail-based copy)');
    const { blob, headers } = await gmFetchBlob(url);
    const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(headers || '');
    const mime = (ctMatch && ctMatch[1]) || blob.type || '';
    if (/text\/html/i.test(mime)) throw new Error('got an HTML page instead of media (signed URL rejected — are you signed in?)');
    let ext = extFromMime(mime, item.kind);
    try { ext = sniffExt(new Uint8Array(await blob.slice(0, 16).arrayBuffer())) || ext; } catch (e) { /* ignore */ }
    if (as) {
      if (viaPoster) throw new Error(`Flow lists it at ${as.size}, but only a preview could be fetched`);
      let long = 0;
      try { const bm = await PAGE.createImageBitmap(blob); long = Math.max(bm.width, bm.height); if (bm.close) bm.close(); } catch (e) { /* can't decode here: trust Flow's menu */ }
      if (long && long < sizeRank(as.size) * 0.85) throw new UpscaleDeferError(`Flow's menu says ${as.label}, but the original it served is only ${long} px on its long side`);
    }
    const name = buildFileName(item, ext, settings.namePattern, viaPoster ? 'preview' : as ? as.label : '');
    const rel = buildRelPath(item, name, pathOptsFor(item, settings, !!as, as && as.size));
    const saved = await saveBlob(blob, rel, settings);
    if (as) return { name, path: saved.path, bytes: blob.size, how: saved.how, fellBack: saved.fellBack, viaPoster: false, upscaled: true, native: true, size: as.size, qualityLabel: as.label };
    return { name, path: saved.path, bytes: blob.size, how: saved.how, fellBack: saved.fellBack, viaPoster, upscaled: false, qualityLabel: viaPoster ? 'preview' : 'original' };
  }

  // ---------------------------------------------------------------------------
  // Upscaled quality: drive Flow's own Download menu for a tile
  // ---------------------------------------------------------------------------

  const batchObserved = [];
  (function startNetObserver() {
    try {
      const po = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (e.name && e.name.includes('/data/batchexecute')) batchObserved.push({ t: Date.now(), url: e.name, bytes: e.transferSize || e.encodedBodySize || 0, status: e.responseStatus || 0 });
        if (batchObserved.length > 3000) batchObserved.splice(0, batchObserved.length - 1500);
      });
      po.observe({ type: 'resource', buffered: true });
    } catch (e) { /* ignore */ }
  })();
  function upscaleRpcRe(settings) {
    const ids = String(settings.rpcUpscaleIds || '').split(',').map((s) => s.trim()).filter(Boolean).map(escapeRe);
    return ids.length ? new RegExp('rpcids=(' + ids.join('|') + ')') : /rpcids=(SPrCad|p0UkFb)/;
  }
  function upscaleCallsSince(t0, settings) { const re = upscaleRpcRe(settings); return batchObserved.filter((b) => b.t >= t0 && (re.test(b.url) || b.bytes > 300000)); }

  const toastLog = [];
  const TOAST_SEL = '[role="alert"],[role="status"],[aria-live],mat-snack-bar-container,.mat-mdc-snack-bar-container,[class*="snack"],[class*="toast"],[class*="notification"],[class*="banner"]';
  const LIMIT_RE = /(daily|per day|today|24\s*-?\s*hours?).{0,60}(limit|quota|maximum|max\b|allowance)|(limit|quota|maximum|max\b|allowance).{0,60}(daily|per day|today|24\s*-?\s*hours?)|reached (your|the) .{0,40}limit|no (more )?upscales? (left|remaining)|out of upscales|upscale (limit|quota)|too many (upscale|request|download)|rate.?limit|try again (tomorrow|later)|downloads? (are )?(temporarily )?(paused|throttled)/i;
  const FAIL_RE = /upscal\w*.{0,40}(fail|error|unable|couldn|can.t|wrong|not available)|(fail|error|unable|couldn|can.t|wrong).{0,40}upscal|download (has )?(failed|error)|something went wrong|could not (download|export|save)/i;
  (function startToastObserver() {
    try {
      const mo = new MutationObserver((muts) => {
        for (const m of muts) {
          for (const n of m.addedNodes) {
            if (!n || n.nodeType !== 1) continue;
            const txt = (n.textContent || '').replace(/\s+/g, ' ').trim();
            if (!txt || txt.length > 400) continue;
            let roleish = false;
            try { roleish = n.matches(TOAST_SEL) || !!n.querySelector(TOAST_SEL); } catch (e) { /* ignore */ }
            if (roleish || ((FAIL_RE.test(txt) || LIMIT_RE.test(txt)) && txt.length < 220)) toastLog.push({ t: Date.now(), text: txt });
          }
        }
        if (toastLog.length > 300) toastLog.splice(0, 150);
      });
      mo.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
  })();
  function toastsSince(t0) { return toastLog.filter((x) => x.t >= t0); }
  class UpscaleLimitError extends Error { constructor(toast, msg) { super(msg || `Flow reports the upscale limit: "${toast}"`); this.limit = true; this.toast = toast; } }
  /** Closes Flow's "Upscaling failed!" message, so an old one can't be counted against the next try. */
  function dismissFlowErrors() {
    try {
      for (const b of document.querySelectorAll('button')) {
        if (!/dismiss/i.test(textOf(b)) || !isVisible(b)) continue;
        const box = b.closest(TOAST_SEL) || b.parentElement;
        if (box && FAIL_RE.test(box.textContent || '')) clickEl(b);
      }
    } catch (e) { /* ignore */ }
  }
  class UpscaleDeferError extends Error { constructor(msg, noGrid) { super(msg); this.defer = true; this.noGrid = !!noGrid; } }

  function fireMouse(el, type, init) {
    const Ctor = (type.startsWith('pointer') && typeof PAGE.PointerEvent === 'function') ? PAGE.PointerEvent : PAGE.MouseEvent;
    el.dispatchEvent(new Ctor(type, Object.assign({ bubbles: !/enter|leave/.test(type), cancelable: true, composed: true, view: PAGE }, init || {})));
  }
  function pointInit(el, extra) {
    const r = el.getBoundingClientRect();
    return Object.assign({ clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2), pointerType: 'mouse', pointerId: 1, isPrimary: true }, extra || {});
  }
  function hoverEl(el) { const init = pointInit(el); for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) fireMouse(el, t, init); }
  function clickEl(el) {
    const init = pointInit(el, { button: 0 });
    for (const t of ['pointerdown', 'mousedown']) fireMouse(el, t, Object.assign({}, init, { buttons: 1 }));
    try { if (el.focus) el.focus(); } catch (e) { /* ignore */ }
    for (const t of ['pointerup', 'mouseup', 'click']) fireMouse(el, t, Object.assign({}, init, { buttons: 0 }));
  }
  function keyEscape(target) {
    for (const t of ['keydown', 'keyup']) target.dispatchEvent(new PAGE.KeyboardEvent(t, { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true }));
  }
  function pressEscape() { for (const target of [document.activeElement, document.body]) if (target) keyEscape(target); }
  const isVisible = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  /** The menus that hold these menu items. */
  function menusOf(items) { return uniq((items || []).map((m) => m.closest('[role="menu"]') || m.parentElement).filter(Boolean)); }
  /** The click-catcher Angular Material puts behind a menu (cdk overlay); a click on it closes the menu. */
  function menuBackdrop(menu) {
    const pane = menu.closest('.cdk-overlay-pane');
    for (let el = pane; el && el.parentElement; el = el.parentElement) {
      for (let b = el.previousElementSibling; b; b = b.previousElementSibling) if (b.classList.contains('cdk-overlay-backdrop')) return b;
      if (el.parentElement.classList.contains('cdk-overlay-container')) break;
    }
    return null;
  }
  /** Closes the menus a run opened on a tile, and checks they really closed. Live 2026-12-14: when the script
   *  backs out of the Download submenu without picking a size (a picture Flow made at 2K), Escape closes only
   *  the submenu and the main menu (Move to trash, Flag output) stays open; a 2K run left one per picture.
   *  A click on the menu's backdrop closes it. Picking a size closes both by itself. So: Escape on the menus,
   *  then the backdrop, then the tile's button again. Never clicks a menu item, and presses the button only
   *  while it says its menu is open. Returns whether none is left open. */
  async function closeMenus(menus, trigger) {
    const open = () => menus.filter((m) => m.isConnected && isVisible(m));
    if (!open().length) return true;
    for (const m of open().reverse()) { const f = document.activeElement; keyEscape(f && m.contains(f) ? f : m); } // the submenu first
    pressEscape();
    if (await waitUntil(() => !open().length, 600, 60)) return true;
    for (const b of uniq(open().map(menuBackdrop).filter(Boolean))) clickEl(b); // a menu and its submenu share one
    if (await waitUntil(() => !open().length, 600, 60)) return true;
    if (trigger && trigger.isConnected && trigger.getAttribute('aria-expanded') === 'true') { clickEl(trigger); if (await waitUntil(() => !open().length, 600, 60)) return true; }
    return false;
  }
  let menuWarnings = 0;
  function visibleMenuItems() { return Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]')).filter(isVisible); }
  const textOf = (el) => ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').trim();
  async function waitUntil(fn, ms, step) {
    const t0 = Date.now();
    for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(step || 120); }
  }

  const TILE_SELECTOR = 'flow-tile-container, flow-image-tile, flow-video-tile, [class*="tile-container"], [class*="Tile"], [class*="tile"]';
  function posterTokens(item) {
    const out = [];
    for (const u of (item.urls && item.urls.poster) || []) { const m = u.match(/\/asb\/([^=?&/]+)/); if (m) out.push(m[1]); }
    return uniq(out);
  }
  const cssQuote = (s) => '"' + String(s).replace(/["\\]/g, '\\$&') + '"';
  function findTileNow(item) {
    const tokens = posterTokens(item);
    let el = null;
    if (tokens.length) el = document.querySelector(tokens.map((t) => `img[src*=${cssQuote(t)}]`).join(','));
    if (!el) el = document.querySelector(`[data-media-id=${cssQuote(item.mediaId)}], a[href*=${cssQuote(item.mediaId)}], img[src*=${cssQuote(item.mediaId)}]`);
    if (!el) return null;
    return el.closest(TILE_SELECTOR) || el.parentElement;
  }
  function scrollContainerOf(el) {
    let n = el;
    while (n && n !== document.body && n !== document.documentElement) {
      const cs = getComputedStyle(n);
      if (/(auto|scroll)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 10) return n;
      n = n.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }
  const nudgeScroll = (sc) => { try { sc.dispatchEvent(new PAGE.Event('scroll', { bubbles: false })); } catch (e) { /* ignore */ } };
  const asbToken = (src) => { const m = String(src || '').match(/\/asb\/([^=?&/]+)/); return m ? m[1] : null; };
  let gridCache = null;
  function gridIndexFor(projectId) {
    if (!lastScan) return null;
    if (gridCache && gridCache.at === lastScan.at && gridCache.pid === projectId) return gridCache;
    const ranks = gridRanks(lastScan.items, projectId);
    const byToken = new Map();
    for (const it of lastScan.items) {
      const r = ranks.get(it.mediaId);
      if (r != null) for (const t of posterTokens(it)) byToken.set(t, r);
    }
    gridCache = { at: lastScan.at, pid: projectId, ranks, byToken };
    return gridCache;
  }
  /** Grid positions of the tiles currently drawn inside the scroller's viewport. */
  function renderedRanks(sc, byToken) {
    const isPage = sc === document.scrollingElement || sc === document.documentElement;
    const top = isPage ? 0 : sc.getBoundingClientRect().top;
    const out = [];
    for (const img of document.querySelectorAll('img[src*="/asb/"]')) {
      const r = byToken.get(asbToken(img.src));
      if (r == null) continue;
      const y = img.getBoundingClientRect().top - top + sc.scrollTop;
      if (y > sc.scrollTop - 50 && y < sc.scrollTop + sc.clientHeight + 50) out.push({ r, y });
    }
    return out;
  }
  async function settleGrid(sc, byToken) {
    let last = '', same = 0;
    for (let k = 0; k < 20; k++) {
      await sleep(150);
      const sig = renderedRanks(sc, byToken).map((x) => x.r).join(',');
      if (sig && sig === last) { if (++same >= 2) return; } else same = 0;
      last = sig;
    }
  }
  // Flow's grid is virtual (only ~100 tiles exist at a time), so jump to where the picture should
  // be from its grid position, then correct using the positions of the tiles that got drawn.
  async function jumpToTile(item, sc) {
    const g = gridIndexFor(currentProjectId());
    const target = g && g.ranks.get(item.mediaId);
    if (target == null) return { tile: null, absent: !!(g && g.ranks.size && offGrid(item)) };
    let bracketed = 0;
    for (let step = 0; step < 12 && !stopFlag; step++) {
      const tile = findTileNow(item);
      if (tile) return { tile };
      const R = renderedRanks(sc, g.byToken);
      let y;
      if (!R.length) y = sc.scrollTop + sc.clientHeight * 0.5;
      else {
        // Tiles on both sides of it are drawn but it is not: Flow does not show it in the grid.
        if (R.some((x) => x.r < target) && R.some((x) => x.r > target) && ++bracketed >= 2) return { tile: null, absent: true };
        const rows = uniq(R.map((x) => Math.round(x.y))).sort((a, b) => a - b);
        const pitch = rows.length > 1 ? (rows[rows.length - 1] - rows[0]) / (rows.length - 1) : sc.clientHeight / 3;
        const cols = Math.max(...rows.map((t) => R.filter((x) => Math.round(x.y) === t).length));
        let a = R[0];
        for (const x of R) if (Math.abs(x.r - target) < Math.abs(a.r - target)) a = x;
        const dRows = (target - a.r) / cols;
        y = Math.abs(dRows) < 1.5 ? sc.scrollTop + Math.sign(dRows || 1) * sc.clientHeight * 0.4 : a.y + dRows * pitch - sc.clientHeight / 2;
      }
      sc.scrollTop = Math.max(0, y); nudgeScroll(sc);
      await settleGrid(sc, g.byToken);
    }
    return { tile: findTileNow(item), known: true };
  }
  async function findTile(item) {
    let tile = findTileNow(item);
    if (tile) return tile;
    const anyTile = document.querySelector('img[src*="/asb/"]') || document.querySelector(TILE_SELECTOR);
    if (!anyTile) throw new UpscaleDeferError('no project grid is visible in this tab (open the project and keep the tab in the foreground)', true);
    const sc = scrollContainerOf(anyTile);
    activity('Scrolling the grid to it…');
    const j = await jumpToTile(item, sc);
    if (j.tile) return j.tile;
    if (j.absent) return null;
    const startTop = sc.scrollTop;
    if (j.known) {
      // Its grid position is known, so it is near here: look a few screens up and down rather than
      // sweeping the whole project from the top for one picture.
      activity('Looking around that spot in the grid…');
      const stepPx = Math.max(200, sc.clientHeight * 0.6);
      for (let k = 1; k <= 8 && !stopFlag; k++) {
        for (const dir of [1, -1]) {
          sc.scrollTop = Math.max(0, startTop + dir * k * stepPx); nudgeScroll(sc);
          await sleep(300);
          tile = findTileNow(item);
          if (tile) return tile;
        }
      }
      sc.scrollTop = startTop; nudgeScroll(sc);
      return null;
    }
    // Fallback when the grid order is unknown: sweep the whole grid from the top.
    activity('Searching the whole grid for it…');
    sc.scrollTop = 0; nudgeScroll(sc); await sleep(350);
    let lastTop = -1, stalls = 0;
    for (let i = 0; i < 400 && !stopFlag; i++) {
      tile = findTileNow(item);
      if (tile) return tile;
      sc.scrollTop += Math.max(200, sc.clientHeight * 0.7);
      nudgeScroll(sc);
      await sleep(300);
      if (Math.abs(sc.scrollTop - lastTop) < 2) { if (++stalls >= 3) break; } else stalls = 0;
      lastTop = sc.scrollTop;
    }
    sc.scrollTop = startTop; nudgeScroll(sc);
    return null;
  }
  function optionsRe(settings) { try { return new RegExp(settings.optionsLabel || DEFAULT_SETTINGS.optionsLabel, 'i'); } catch (e) { return new RegExp(DEFAULT_SETTINGS.optionsLabel, 'i'); } }
  // Flow (2026-10) hides each tile's hotbar with CSS :hover, which synthetic mouse events cannot
  // trigger. Its "More options" button still opens the menu when clicked while hidden, so a
  // labelled menu trigger is used whether or not it is visible; unlabelled guesses must be visible.
  function optionsButtonIn(tile, settings) {
    const re = optionsRe(settings);
    const label = (b) => (b.getAttribute('aria-label') || '') + ' ' + (b.title || '');
    const isTrigger = (b) => /^(menu|true)$/.test(b.getAttribute('aria-haspopup') || '');
    const roots = uniq([tile, tile.parentElement, tile.closest('flow-grid-tile-container, [role="group"]')].filter(Boolean));
    for (const root of roots) {
      const all = Array.from(root.querySelectorAll('button, [role="button"]'));
      const pref = all.find((b) => isTrigger(b) && re.test(label(b))) || all.find((b) => re.test(label(b))) || all.find(isTrigger);
      if (pref) return pref;
      const vis = all.filter(isVisible);
      if (vis.length) return vis[vis.length - 1];
    }
    return null;
  }
  const DOWNLOAD_WORDS_RE = /download|descargar|t[ée]l[ée]charger|herunterladen|scarica|baixar|ダウンロード|下载|다운로드/i;
  function isDownloadItem(text, settings) {
    if (settings.downloadLabel && settings.downloadLabel.toLowerCase() !== 'download') { try { if (new RegExp(escapeRe(settings.downloadLabel), 'i').test(text)) return true; } catch (e) { /* ignore */ } }
    return DOWNLOAD_WORDS_RE.test(text);
  }

  let lastMenuTexts = [];
  const resRank = (t) => { const m = t.match(/(\d+)\s*(k|p)\b/i); if (!m) return 0; const n = parseInt(m[1], 10); return m[2].toLowerCase() === 'k' ? n * 1000 : n; };
  /** The upscaled size wanted for this kind of item. */
  function pickUpscaleSize(kind, settings) { return kind === 'video' ? String(settings.videoUpscale || '1080p') : String(settings.imageUpscale || '2K'); }
  function pickResolutionItem(items, settings, kind) {
    const wantRes = pickUpscaleSize(kind, settings);
    const labelRe = new RegExp(escapeRe(settings.upscaleLabel || 'upscal'), 'i');
    const isDisabled = (el) => !!el.disabled || el.getAttribute('aria-disabled') === 'true';
    const notGif = items.filter((el) => !/gif/i.test(textOf(el)) && !isDisabled(el)); // e.g. 4K locked behind "Upgrade"
    const up = notGif.filter((el) => labelRe.test(textOf(el)));
    const resRe = new RegExp(wantRes.replace(/\s+/g, '').replace(/(\d)([kp])$/i, '$1\\s*$2'), 'i');
    return up.find((el) => resRe.test(textOf(el))) || up.slice().sort((a, b) => resRank(textOf(b)) - resRank(textOf(a)))[0] || null;
  }
  function armDownloadCapture() {
    const W = PAGE;
    const state = { blob: null, blobUrl: null, anchor: null, link: null, waiters: [] };
    const notify = () => { for (const w of state.waiters.splice(0)) w(); };
    let origCreate = null, origClick = null;
    try {
      origCreate = W.URL.createObjectURL;
      W.URL.createObjectURL = function (obj) {
        const u = origCreate.call(this, obj);
        try { if (obj && typeof obj.type === 'string' && /^(image|video)\//.test(obj.type) && obj.size > 100000) { state.blob = obj; state.blobUrl = u; notify(); } } catch (e) { /* ignore */ }
        return u;
      };
    } catch (e) { origCreate = null; }
    try {
      origClick = W.HTMLAnchorElement.prototype.click;
      W.HTMLAnchorElement.prototype.click = function () {
        try {
          if (this.hasAttribute('download') && /^(blob|data):/.test(this.href || '')) { state.anchor = { href: this.href, name: this.getAttribute('download') }; notify(); return; }
          if (this.hasAttribute('download') || /flow-content\.google|googleusercontent\.com|storage\.googleapis\.com/.test(this.href || '')) { state.link = true; notify(); } // Flow saves this one itself
        } catch (e) { /* ignore */ }
        return origClick.apply(this, arguments);
      };
    } catch (e) { origClick = null; }
    return {
      canSuppress: !!origClick, state,
      wait(ms) {
        return new Promise((res) => {
          if (state.anchor || state.link) return res(state);
          const t = setTimeout(() => res(state), ms);
          state.waiters.push(() => { clearTimeout(t); setTimeout(() => res(state), state.anchor ? 0 : 400); });
        });
      },
      disarm() {
        try { if (origCreate) W.URL.createObjectURL = origCreate; } catch (e) { /* ignore */ }
        try { if (origClick) W.HTMLAnchorElement.prototype.click = origClick; } catch (e) { /* ignore */ }
      },
    };
  }

  async function uiDownloadUpscaled(item, settings, savedSize, log) {
    if (!currentProjectId()) throw new UpscaleDeferError('upscaled mode needs a project page open in this tab', true);
    if (item.projectId && item.projectId.toLowerCase() !== currentProjectId()) throw new UpscaleDeferError('belongs to another project; only the open project\'s grid can be driven');
    activity('Finding its tile in the grid…');
    const tile = await findTile(item);
    if (!tile) throw new UpscaleDeferError('tile not found in the grid (Flow does not show it there, or the thumbnail did not match)');
    try { tile.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) { /* ignore */ }
    await sleep(250);
    hoverEl(tile);
    const img = tile.querySelector('img'); if (img) hoverEl(img);
    const btn = await waitUntil(() => optionsButtonIn(tile, settings), 2500);
    if (!btn) throw new UpscaleDeferError('no options button appeared on the tile after hover');
    activity('Opening its menu…');
    const before = new Set(visibleMenuItems());
    clickEl(btn);
    const menu = await waitUntil(() => { const v = visibleMenuItems().filter((m) => !before.has(m)); return v.length ? v : null; }, 3000);
    if (!menu) throw new UpscaleDeferError('tile menu did not open');
    lastMenuTexts = menu.map(textOf);
    const menus = menusOf(menu);
    // However this ends, the tile's menus are closed and checked, so none is left open on the page.
    let shutting = null;
    const shut = () => shutting || (shutting = (async () => { // once per picture
      if (await closeMenus(menus, btn)) return;
      if (log && menuWarnings++ < 3) log(`⚠ Flow's menu for ${item.mediaId.slice(0, 8)} stayed open after its download. Nothing in it was clicked; reloading the Flow tab after the run closes it.`);
    })());
    const dl = menu.find((m) => isDownloadItem(textOf(m), settings));
    if (!dl) { await shut(); throw new UpscaleDeferError('no Download entry in the tile menu: ' + lastMenuTexts.join(' | ')); }
    const seen = new Set(visibleMenuItems());
    const t0 = Date.now();
    const capture = armDownloadCapture();
    try {
      hoverEl(dl); clickEl(dl);
      const sub = await waitUntil(() => { const v = visibleMenuItems().filter((m) => !seen.has(m)); return v.length ? v : null; }, 2500);
      let chosenText = 'direct download', upscaled = false;
      if (sub) {
        menus.push(...menusOf(sub).filter((m) => !menus.includes(m)));
        lastMenuTexts = sub.map(textOf);
        const wantSize = pickUpscaleSize(item.kind, settings);
        const sizes = readSizeMenu(sub.map((el) => ({ text: textOf(el), disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true' })), wantSize, settings.upscaleLabel);
        if (sizes.native >= 0) {
          // Already this size in Flow (e.g. "2K Original size (2K)"): no upscale needed, the original is the file.
          return { native: true, nativeText: textOf(sub[sizes.native]) };
        }
        const chosen = pickResolutionItem(sub, settings, item.kind);
        if (!chosen) {
          if (sizes.limitGreyed.length) throw new UpscaleLimitError(sizes.limitGreyed.join(', '), `Flow's upscale entries are greyed out (${sizes.limitGreyed.join(', ')}), so no upscales are left`);
          throw new UpscaleDeferError(`Flow's menu offers no ${wantSize} for this picture (${lastMenuTexts.join(' | ')})`);
        }
        chosenText = textOf(chosen); upscaled = true;
        const gotSize = (chosenText.match(/\d+\s*[kp]\b/i) || [''])[0];
        if (gotSize && savedSize && doneKey('', true, gotSize) !== doneKey('', true, wantSize) && savedSize(gotSize)) {
          // e.g. 4K is locked on this plan and its 2K is already saved
          throw new UpscaleDeferError(`${wantSize} isn't available in Flow's menu, and its ${gotSize.replace(/\s+/g, '')} is already saved`);
        }
        hoverEl(chosen); clickEl(chosen);
      }
      const shownSize = (chosenText.match(/\d+\s*[kp]\b/i) || [pickUpscaleSize(item.kind, settings)])[0].replace(/\s+/g, '');
      activity(upscaled ? `Flow is upscaling to ${shownSize}…` : 'Waiting for Flow\'s download…');
      const timeoutMs = Math.max(10, settings.upscaleTimeoutSec || 120) * 1000 * (item.kind === 'video' ? 3 : 1); // video upscales take longer
      const deadline = Date.now() + timeoutMs;
      let signal = null;
      const checkToasts = () => {
        for (const t of toastsSince(t0)) {
          if (LIMIT_RE.test(t.text)) throw new UpscaleLimitError(t.text);
          if (FAIL_RE.test(t.text)) {
            const codes = uniq(upscaleCallsSince(t0, settings).map((b) => b.status).filter(Boolean));
            const err = new Error(`Flow reported: "${t.text}"${codes.length ? ` (server answered ${codes.join(', ')})` : ''}`);
            err.refused = true; // Flow's own refusal, as opposed to the script failing to drive the page
            throw err;
          }
        }
      };
      // Stop waits for this file: Flow finishes an upscale it has started and downloads it anyway, and with
      // nothing catching it the file lands loose under Flow's own name, unrecorded, so the next run upscales it again.
      let stopNoted = false;
      while (Date.now() < deadline) {
        if (stopFlag && !stopNoted) { stopNoted = true; activity(`Stopping after this picture: Flow is still making its ${upscaled ? shownSize : 'file'}…`, { untilMs: deadline - Date.now() }); }
        const st = await capture.wait(Math.min(1500, Math.max(50, deadline - Date.now())));
        checkToasts();
        if (st.anchor || st.blob || st.link) { signal = 'file'; break; }
        if (upscaleCallsSince(t0, settings).length) { signal = 'rpc'; await capture.wait(5000); checkToasts(); break; }
      }
      await shut(); // straight away, before the file is saved
      const avgKey = item.kind === 'video' ? AVG_UP_VIDEO_KEY : AVG_UP_KEY;
      if (signal && upscaled) { const d = Date.now() - t0; const avg = store.get(avgKey, 0); store.set(avgKey, Math.round(avg ? avg * 0.7 + d * 0.3 : d)); }
      if (signal) activity('Saving the file…');
      if (!signal) throw new UpscaleDeferError(`no completion signal within ${timeoutMs / 1000}s after choosing "${chosenText}" (Flow may still be working; it stays queued)`);
      const st = capture.state;
      const tag = chosenText.replace(/[^\w\s-]/g, '').trim();
      const qualityLabel = upscaled ? (tag || 'upscaled') : 'original';
      if (st.anchor && capture.canSuppress) {
        let blob = st.blob;
        if (!blob || st.anchor.href !== st.blobUrl) { try { blob = await (await fetch(st.anchor.href)).blob(); } catch (e) { blob = blob || null; } }
        if (!blob) throw new Error('intercepted the download but could not read its bytes');
        let ext = extFromMime(blob.type, item.kind);
        try { ext = sniffExt(new Uint8Array(await blob.slice(0, 16).arrayBuffer())) || ext; } catch (e) { /* ignore */ }
        const name = buildFileName(item, ext, settings.namePattern, upscaled ? tag : '');
        const rel = buildRelPath(item, name, pathOptsFor(item, settings, upscaled, shownSize));
        capture.disarm();
        const saved = await saveBlob(blob, rel, settings);
        return { name, path: saved.path, bytes: blob.size, how: saved.how, fellBack: saved.fellBack, viaPoster: false, upscaled, size: upscaled ? shownSize : '', qualityLabel };
      }
      await pacedSleep(Math.min(15000, 1500 + (st.blob ? st.blob.size / 2e6 * 1000 : 3000)));
      return { name: `${chosenText} — saved by Flow under its own filename`, path: '', bytes: st.blob ? st.blob.size : 0, how: 'flow-ui', viaPoster: false, upscaled, size: upscaled ? shownSize : '', qualityLabel, flowNamed: true };
    } finally {
      capture.disarm();
      await shut();
    }
  }

  // ---------------------------------------------------------------------------
  // Learn mode: watch the page's own traffic and the menus you click
  // ---------------------------------------------------------------------------

  const netSamples = [];
  const clickSamples = [];
  let hooksInstalled = false;
  function analyzeBatchText(url, text) {
    try {
      let urlRpcids = '';
      try { urlRpcids = new URL(url, location.origin).searchParams.get('rpcids') || ''; } catch (e) { /* ignore */ }
      for (const f of parseBatchResponse(text)) {
        if (!f.payload) { netSamples.push({ t: Date.now(), rpcid: f.rpcid, size: 0, error: true, urlRpcids }); continue; }
        const json = JSON.stringify(f.payload);
        const items = extractItems(f.payload).items.length;
        const hasContent = collectUrls(f.payload).some((u) => u.includes(CONTENT_HOST));
        const hasBig = collectStrings(f.payload).some((s) => s.length > 50000);
        const numbersOnly = Array.isArray(f.payload) && f.payload.length > 0 && f.payload.length <= 4 && f.payload.every((x) => typeof x === 'number' || x == null);
        netSamples.push({ t: Date.now(), rpcid: f.rpcid, size: json.length, items, hasContent, hasBig, numbersOnly, urlRpcids });
      }
      if (netSamples.length > 400) netSamples.splice(0, 200);
    } catch (e) { /* ignore */ }
  }
  function onLearnClick(e) {
    try {
      if (!e.isTrusted) return; // only learn from the human, not from our own synthetic clicks
      const el = e.target && e.target.closest && e.target.closest('[role="menuitem"],[role="menuitemradio"],button,[role="button"]');
      if (!el) return;
      const isMenuItem = /^menuitem/.test(el.getAttribute('role') || '');
      const sample = { t: Date.now(), kind: isMenuItem ? 'menuitem' : 'button', text: textOf(el), ariaLabel: el.getAttribute('aria-label') || '', inTile: !!el.closest(TILE_SELECTOR), visibleBefore: visibleMenuItems().map(textOf), visibleAfter: null };
      clickSamples.push(sample); if (clickSamples.length > 60) clickSamples.splice(0, 30);
      setTimeout(() => { sample.visibleAfter = visibleMenuItems().map(textOf); }, 450);
    } catch (err) { /* ignore */ }
  }
  function installLearnHooks() {
    if (hooksInstalled) return; hooksInstalled = true;
    try {
      const origFetch = PAGE.fetch;
      PAGE.fetch = function (input, init) {
        const p = origFetch.apply(this, arguments);
        try {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/data/batchexecute')) p.then((resp) => { try { resp.clone().text().then((t) => analyzeBatchText(url, t)).catch(() => {}); } catch (e) { /* ignore */ } }).catch(() => {});
        } catch (e) { /* ignore */ }
        return p;
      };
    } catch (e) { /* ignore */ }
    try {
      const X = PAGE.XMLHttpRequest.prototype;
      const origOpen = X.open, origSend = X.send;
      X.open = function (method, url) { try { this.__fbdUrl = String(url); } catch (e) { /* ignore */ } return origOpen.apply(this, arguments); };
      X.send = function () {
        try {
          if (this.__fbdUrl && this.__fbdUrl.includes('/data/batchexecute')) {
            this.addEventListener('load', () => { try { if (!this.responseType || this.responseType === 'text') analyzeBatchText(this.__fbdUrl, this.responseText); } catch (e) { /* ignore */ } });
          }
        } catch (e) { /* ignore */ }
        return origSend.apply(this, arguments);
      };
    } catch (e) { /* ignore */ }
    document.addEventListener('click', onLearnClick, true);
  }
  function learnedNow() {
    const inferred = inferLearned(netSamples, clickSamples);
    const prev = loadLearned();
    const merged = Object.assign({}, prev, inferred, { at: Date.now() });
    if (Object.keys(inferred).length) saveLearned(merged);
    return merged;
  }

  // ---------------------------------------------------------------------------
  // Scan / run orchestration
  // ---------------------------------------------------------------------------

  let running = false;
  let lastScan = null;
  function localInputToMs(v) { if (!v) return null; const t = new Date(v).getTime(); return isNaN(t) ? null : t; }
  function msToLocalInput(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; }

  function targetProjectIds(settings) {
    if (settings.scope === 'current') { const cur = currentProjectId(); return cur ? [cur] : []; }
    return uniq((settings.selectedProjects || []).map((s) => s.toLowerCase()).concat(parseExtraProjects(settings.extraProjects)));
  }
  function filterItems(items, settings, opts) {
    opts = opts || {};
    const since = opts.ignoreDates ? null : localInputToMs(settings.sinceLocal);
    const until = opts.ignoreDates ? null : localInputToMs(settings.untilLocal);
    const done = opts.done || (settings.skipDone && !opts.ignoreDone ? loadDone() : null);
    // Favorites only ignores Last saved: a heart can come long after newer pictures were saved, and the history skips what's saved.
    const spots = settings.favoritesOnly ? null : opts.spots || (settings.fromLastSaved && !opts.ignoreDone ? loadSpots() : null);
    const inc = compileTerms(settings.keywordInclude), exc = compileTerms(settings.keywordExclude);
    const modelRe = settings.modelFilter ? new RegExp(escapeRe(settings.modelFilter), 'i') : null;
    const out = { keep: [], skippedDone: 0, skippedMarked: 0, skippedBehind: 0, skippedType: 0, skippedDate: 0, skippedUndated: 0, skippedKeyword: 0, skippedModel: 0, skippedUpload: 0, skippedEdits: 0, skippedRefs: 0, skippedTrash: 0, skippedCopies: 0, skippedNotFavorite: 0 };
    for (const it of items) {
      const kind = it.kind || 'unknown';
      const wantKind = (kind === 'image' && settings.images) || (kind === 'video' && settings.videos) || (kind === 'unknown' && (settings.images || settings.videos));
      if (!wantKind) { out.skippedType++; continue; }
      if (it.hidden === 'upscale') { out.skippedCopies++; continue; } // a copy of a picture that is in the grid
      if (it.trashed || it.hidden === 'other') { if (!settings.includeTrash) { out.skippedTrash++; continue; } }
      else if (it.hidden === 'edit' && !settings.includeEditVersions) { out.skippedEdits++; continue; }
      else if (it.hidden === 'reference' && !settings.includeReferences) { out.skippedRefs++; continue; }
      if (settings.favoritesOnly && !it.favorite) { out.skippedNotFavorite++; continue; }
      if (settings.excludeUploads && !it.hasRecord) { out.skippedUpload++; continue; }
      if (!matchesKeywords([it.title, it.prompt], inc, exc)) { out.skippedKeyword++; continue; }
      if (modelRe && !modelRe.test(it.model || '')) { out.skippedModel++; continue; }
      if (it.createdMs == null) {
        if (!settings.includeUndated && !opts.ignoreDates) { out.skippedUndated++; continue; }
      } else {
        if (since != null && it.createdMs < since) { out.skippedDate++; continue; }
        if (until != null && it.createdMs > until) { out.skippedDate++; continue; }
      }
      if (settings.skipDone && !opts.ignoreDone) {
        const saved = savedEntry(it, settings, done);
        if (saved) { out.skippedDone++; if (saved.manual) out.skippedMarked++; continue; }
      }
      if (spots && !offGrid(it) && it.createdMs != null) {
        const spot = spotFor(spots, it, settings);
        if (spot != null && it.createdMs < spot) { out.skippedBehind++; continue; }
      }
      out.keep.push(it);
    }
    out.keep.sort((a, b) => (a.createdMs || 0) - (b.createdMs || 0));
    return out;
  }
  function skipSummaryShort(f) { return 'skipped ' + (skipSummary(f).split(', ').filter((x) => !/^0 /.test(x)).join(', ') || 'nothing'); }
  function skipSummary(f) {
    const parts = [`${f.skippedDone} already downloaded${f.skippedMarked ? ` (${f.skippedMarked} only marked by hand, no file saved)` : ''}`, `${f.skippedDate} outside date range`, `${f.skippedType} wrong type`, `${f.skippedUndated} undated`];
    if (f.skippedBehind) parts.push(`${f.skippedBehind} older than the last saved one`);
    if (f.skippedKeyword) parts.push(`${f.skippedKeyword} keyword`);
    if (f.skippedModel) parts.push(`${f.skippedModel} model`);
    if (f.skippedUpload) parts.push(`${f.skippedUpload} uploads`);
    if (f.skippedEdits) parts.push(`${f.skippedEdits} earlier versions of edits`);
    if (f.skippedRefs) parts.push(`${f.skippedRefs} reference images`);
    if (f.skippedTrash) parts.push(`${f.skippedTrash} in the Trash`);
    if (f.skippedCopies) parts.push(`${f.skippedCopies} upscaled copies Flow keeps`);
    if (f.skippedNotFavorite) parts.push(`${f.skippedNotFavorite} not favorites`);
    return parts.join(', ');
  }

  async function scan(settings, log) {
    const ids = targetProjectIds(settings);
    if (!ids.length) throw new Error(settings.scope === 'current' ? 'Open a project page (flow.google.com/project/…) or switch scope to "Selected projects".' : 'No projects selected. Visit the Flow home page so projects can be discovered, or paste project IDs.');
    const all = [], perProject = [];
    for (const pid of ids) {
      if (stopFlag) break;
      log(`Listing project ${projectTitleFor(pid)} (${pid.slice(0, 8)})…`);
      activity(`Listing project ${projectTitleFor(pid) || pid.slice(0, 8)}… (big projects take a few seconds)`);
      const r = await listProjectMedia(pid, settings, log);
      const dates = r.items.map((i) => i.createdMs).filter((x) => x != null);
      const range = dates.length ? `${fmtHuman(Math.min(...dates))} → ${fmtHuman(Math.max(...dates))}` : 'no dates found';
      log(`  ${r.items.length} items via ${r.source || 'n/a'} (${r.items.filter((i) => i.kind === 'image').length} images, ${r.items.filter((i) => i.kind === 'video').length} videos${r.stats && r.stats.favorites ? `, ${r.stats.favorites} favorites` : ''}${r.stats && r.stats.trashed ? `, ${r.stats.trashed} in the Trash` : ''}${r.stats && r.stats.notInGrid ? `, ${r.stats.notInGrid} not in the grid` : ''}); dates ${range}`);
      perProject.push({ projectId: pid, count: r.items.length, source: r.source, stats: r.stats, rawSample: r.raw });
      all.push(...r.items);
      await sleep(settings.delayMs);
    }
    const spots = loadSpots();
    if (seedSpots(spots, all, loadManifest(), loadDone())) saveSpots(spots);
    lastScan = { items: all, perProject, at: Date.now() };
    return lastScan;
  }

  function notifyUser(settings, title, text) {
    if (!settings.notify) return;
    try { if (typeof GM_notification === 'function') GM_notification({ title, text, timeout: 8000 }); } catch (e) { /* ignore */ }
  }
  function recordUpscale() { const l = loadUpscaleLog(); l.push(Date.now()); saveUpscaleLog(l); }
  function upscalesLast24h() { return countSince(loadUpscaleLog(), Date.now() - 86400000); }
  /** Flow's daily upscale limit as seen so far: how many upscales it allowed in the 24 h before it
   *  stopped a run. The highest count seen wins, so a false alarm can't lower it. Copies older than
   *  0.3.15 only kept the time of the last hit, so count the upscale log back from that. */
  function knownFlowLimit(settings) {
    const seen = store.get('fbd.flowLimits', []);
    if (seen.length) return seen.reduce((a, b) => (b.count > a.count ? b : a));
    const at = store.get('fbd.upscaleLimitAt', 0);
    if (!at || settings.dailyUpscaleCap > 0) return null; // with a cap set, that time may be the cap's
    const count = countSince(loadUpscaleLog().filter((t) => t <= at), at - 86400000);
    return count >= 5 ? { count, at } : null;
  }
  function rememberFlowLimit() {
    const count = upscalesLast24h();
    if (count >= 5) store.set('fbd.flowLimits', store.get('fbd.flowLimits', []).concat({ count, at: Date.now() }).slice(-10));
  }
  /** What planRun needs to know about the upscale limits right now. Your own daily cap wins over the learned one. */
  function upscaleLimits(settings, runUps) {
    const now = Date.now(), flow = knownFlowLimit(settings), cap = settings.dailyUpscaleCap > 0 ? settings.dailyUpscaleCap : 0;
    const limitAt = store.get('fbd.upscaleLimitAt', 0), pauseMs = Math.max(1, settings.limitPauseHours || 24) * 3600000;
    return {
      now, log: loadUpscaleLog(), runUps: runUps || 0,
      perDay: cap || (flow ? flow.count : 0),
      perDayFrom: cap ? 'your Daily cap' : flow ? `learned when Flow stopped a run on ${fmtHuman(flow.at).slice(0, 10)}` : '',
      pausedUntil: limitAt && now - limitAt < pauseMs ? limitAt + pauseMs : 0,
    };
  }
  function planFor(items, settings, runUps) {
    const lim = upscaleLimits(settings, runUps);
    return { lim, plan: planRun(items, settings, lim, store.get(AVG_UP_KEY, 0), store.get(AVG_UP_VIDEO_KEY, 0)) };
  }

  async function runDownload(settings, ui, opts) {
    opts = opts || {};
    if (running) return;
    running = true; stopFlag = false;
    const log = ui.log;
    const runStamp = Date.now();
    const rows = [];
    let lockTimer = null;
    try {
      const other = store.get(RUN_LOCK_KEY, null);
      if (runLockBlocks(other, TAB_ID, Date.now())) {
        log(`⚠ Not starting: another Flow tab is already running a download (last seen ${Math.max(1, Math.round((Date.now() - other.at) / 1000))} s ago). Two runs at once overwrite each other's history and share the upscale limit. Stop that one first; if that tab was closed, wait ${Math.ceil(RUN_LOCK_STALE_MS / 60000)} minutes.`);
        ui.finish('Not started: another Flow tab is downloading.');
        return;
      }
      takeRunLock(); lockTimer = setInterval(takeRunLock, 10000);
      const tmIssue = tampermonkeyIssue(settings, typeof GM_info !== 'undefined' ? GM_info : null);
      if (tmIssue) { log(`⚠ Not starting: ${tmIssue}`); ui.finish('Not started: Tampermonkey would save the files without folders. The log says what to change.'); return; }
      const s = await scan(settings, log);
      const f = filterItems(s.items, settings);
      let keep = f.keep;
      const spots = loadSpots(), held = new Map();
      if (opts.exclude && opts.exclude.size) {
        for (const it of keep) if (opts.exclude.has(it.mediaId)) holdSpot(held, it, settings);
        const n0 = keep.length;
        keep = keep.filter((i) => !opts.exclude.has(i.mediaId));
        if (keep.length < n0) log(`Leaving out ${n0 - keep.length} item(s) you unticked in the list.`);
      }
      if (opts.limit) keep = keep.slice(-opts.limit); // newest first for a test run
      log(`${opts.limit ? 'TEST RUN — ' : ''}Matched ${f.keep.length} item(s)${opts.limit ? `, processing ${keep.length}` : ''}. Skipped: ${skipSummary(f)}.`);
      ui.renderItems(keep);
      if (!keep.length) { ui.finish('Nothing to download: ' + skipSummaryShort(f) + '.'); return; }
      if (!opts.limit && narrowsRun(settings)) log('Favorites only, Prompt or Model filters are on, so this run leaves Last saved where it is: a later run without them still finds what they left out.');
      const upMode = anyUpscale(settings);
      let upAllowed = upMode, probing = false;
      const limitPauseMs = Math.max(1, settings.limitPauseHours || 24) * 3600000;
      if (upMode) {
        const cur = currentProjectId();
        if (!cur) log('Upscaled mode needs a project page open in this tab; items to upscale will be deferred.');
        else if (keep.some((i) => upscalable(i, settings) && i.projectId && i.projectId.toLowerCase() !== cur)) log('Upscaled mode can only drive the grid of the project open in this tab; items from other projects are deferred.');
        const what = [settings.quality === 'upscaled' && `pictures (preferring ${settings.imageUpscale})`, settings.videoQuality === 'upscaled' && `videos (preferring ${settings.videoUpscale})`].filter(Boolean).join(' and ');
        const plain = [settings.quality !== 'upscaled' && settings.images && 'Pictures', settings.videoQuality !== 'upscaled' && settings.videos && 'Videos'].filter(Boolean).join(' and ');
        log(`Upscaled mode: Flow will upscale ${what}, else the best size your plan allows, one at a time (pause ${upscalePauseText(settings)} between, at random).${plain ? ` ${plain} are saved at original quality.` : ''}`);
        const limitAt = store.get('fbd.upscaleLimitAt', 0);
        if (limitAt && Date.now() - limitAt < limitPauseMs) {
          if (opts.auto) {
            log(`⏸ Flow's upscale limit was recorded at ${fmtHuman(limitAt)}; upscaling is paused until ${fmtHuman(limitAt + limitPauseMs)} (${settings.onLimit === 'originals' ? 'saving originals meanwhile' : 'those pictures are deferred'}). Automatic runs wait it out; pressing Download checks it.`);
            upAllowed = false;
          } else {
            probing = true;
            log(`Flow's upscale limit was recorded at ${fmtHuman(limitAt)}. Trying one upscale to check: if it works, the pause ends and the run carries on.`);
          }
        }
        if (upAllowed && settings.dailyUpscaleCap > 0) log(`Upscales in the last 24 h: ${upscalesLast24h()} / ${settings.dailyUpscaleCap}`);
      }
      { const { lim, plan } = planFor(keep, settings); log(describePlan(plan, settings, lim)); }
      const done = loadDone();
      let ok = 0, fail = 0, upscalesDone = 0, deferred = 0, failStreak = 0, noGridStreak = 0, gridMissing = false;
      let retryIdx = -1, hiddenRetries = 0, upFailStreak = 0, stoppedEarly = false;
      // Tampermonkey-mode saves that fell back to a plain download: the first is explained in the log, and a
      // setting error (or three in a row) stops the run, so a wrong setting can't scatter a whole run loose in Downloads.
      let loose = 0, looseStreak = 0, looseStop = false;
      const noteSave = (saved, file) => {
        if (!saved) return;
        if (!saved.fellBack) { if (saved.how === 'tampermonkey') looseStreak = 0; return; }
        loose++; looseStreak++;
        const note = looseSaveNote(saved.fellBack, file, looseStreak);
        if (loose === 1) log(`⚠ ${note.text}`);
        if (note.stop) looseStop = true;
      };
      // The two bars on the card: the whole folder at this quality, counting every earlier run.
      const folder = folderItems(s.items, settings), folderLabel = folderQualityLabel(settings);
      const folderProjects = new Set(folder.map((it) => it.projectId || '')).size;
      const folderLeft = folder.length - countSaved(folder, settings, done);
      const barContext = () => ({
        probing, coversFolder: !!settings.skipDone && folderLeft > 0 && keep.length >= folderLeft,
        folder: { saved: countSaved(folder, settings, done), total: folder.length, label: folderLabel, projects: folderProjects },
      });
      // Each deferred item and why, so clicking "deferred" on the card can list them.
      const deferredList = [];
      const defer = (it, reason) => { deferred++; deferredList.push({ it, reason }); holdSpot(held, it, settings); };
      const deferRest = (from, reason) => { for (let j = from; j < keep.length; j++) defer(keep[j], reason); };
      ui.setDeferred(deferredList);
      const pausedText = () => { const at = store.get('fbd.upscaleLimitAt', 0); return at && Date.now() - at < limitPauseMs ? `upscaling is paused until ${fmtHuman(at + limitPauseMs)}` : 'no pause is set, so Download can try again'; };
      const hitLimit = (reason, confirmed) => {
        rememberFlowLimit();
        if (confirmed) store.set('fbd.upscaleLimitAt', Date.now()); // only Flow's own words or greyed-out entries start the pause
        upAllowed = false;
        log(`⚠ ${reason}`);
        notifyUser(settings, 'Flow Bulk Downloader', confirmed ? 'Upscale limit reached — upscaling paused.' : 'Flow stopped upscaling — run again to retry.');
      };
      for (let i = 0; i < keep.length; i++) {
        if (stopFlag) { log('Stopped.'); break; }
        const it = keep[i];
        const needsUp = upscalable(it, settings);
        if (needsUp && gridMissing) { defer(it, 'no usable project grid in this tab (open the project and keep the tab visible)'); continue; }
        if (needsUp && upAllowed && settings.dailyUpscaleCap > 0 && upscalesLast24h() >= settings.dailyUpscaleCap) {
          const oldest = Math.min(...loadUpscaleLog().filter((t) => Date.now() - t < 86400000));
          store.set('fbd.upscaleLimitAt', isFinite(oldest) ? oldest : Date.now());
          upAllowed = false;
          log(`⏸ Daily upscale cap of ${settings.dailyUpscaleCap} reached (counted locally); upscaling pauses until ${fmtHuman((isFinite(oldest) ? oldest : Date.now()) + limitPauseMs)}.`);
          if (settings.onLimit !== 'originals') { deferRest(i, `the run stopped at your Daily cap of ${settings.dailyUpscaleCap} upscales; ${pausedText()}`); log('Remaining upscales are deferred to a later run.'); stoppedEarly = true; break; }
        }
        if (needsUp && !upAllowed && settings.onLimit !== 'originals') { defer(it, `the upscale limit was reached and ${pausedText()}`); continue; }
        if (needsUp && !upAllowed && done[doneKey(it.mediaId, false)]) { defer(it, `its original is already saved; it waits for upscaling (${pausedText()})`); continue; }
        if (needsUp && upAllowed && settings.maxUpscalesPerRun > 0 && upscalesDone >= settings.maxUpscalesPerRun) {
          if (deferred === 0) log(`Per-run upscale budget of ${settings.maxUpscalesPerRun} reached; remaining upscales are deferred to the next run.`);
          defer(it, `the per-run upscale budget of ${settings.maxUpscalesPerRun} was used up`); continue;
        }
        ui.progress(i, keep.length, it, { ok, fail, deferred }, Object.assign({ keep, runUps: upscalesDone }, barContext()));
        try {
          let r, upscaleFailed = false, noUpscale = false;
          if (needsUp && upAllowed) {
            await waitForVisibleTab(log);
            if (stopFlag) continue;
            if (retryIdx !== i) { retryIdx = i; hiddenRetries = 0; }
            const attemptAt = Date.now();
            try {
              r = await uiDownloadUpscaled(it, settings, (size) => !!done[doneKey(it.mediaId, true, size)], log);
              if (r.native) {
                const size = pickUpscaleSize(it.kind, settings);
                activity(`Already ${size} in Flow; downloading the original…`);
                const how = r.nativeText;
                r = await downloadItem(it, settings, log, { size, label: `${size} Original` });
                log(`  ${it.mediaId.slice(0, 8)} is already ${size} in Flow ("${how}"), so its original was saved as the ${size} copy; no upscale used`);
              } else if (!r.upscaled) { noUpscale = true; log(`  Flow's menu offers no upscaled sizes for ${it.mediaId.slice(0, 8)} (e.g. an uploaded picture); saved at original quality and counted as done`); }
              if (r.upscaled && !r.native) {
                upscalesDone++; recordUpscale(); upFailStreak = 0;
                if (probing) { probing = false; store.set('fbd.upscaleLimitAt', 0); log('✔ That upscale worked, so the recorded limit is over. Carrying on.'); }
                if (i < keep.length - 1) { // none after the last one
                  const pauseMs = upscalePauseMs(settings);
                  if (pauseMs) activity('Waiting before the next one so Flow is not rushed…', { untilMs: pauseMs });
                  await pacedSleep(pauseMs);
                }
              }
            } catch (e) {
              if (stopFlag) { log('Stopped.'); break; }
              const hadOrig = !!done[doneKey(it.mediaId, false)];
              if (e && !e.limit && !e.defer) upFailStreak++;
              const next = upscaleFailureStep(e, upFailStreak, probing);
              if (next.step === 'retry') {
                // "Upscaling failed!" is often temporary, and it's also how Flow's real limit can look,
                // so wait and try the same picture again before deciding anything.
                dismissFlowErrors();
                const mins = Math.round(next.waitMs / 60000), tries = UPSCALE_RETRY_WAITS_SEC.length + 1;
                log(`  Flow couldn't upscale ${it.mediaId.slice(0, 8)} (${e.message}). Waiting ${mins} min, then trying it again (try ${upFailStreak + 1} of ${tries}).`);
                activity(`Flow refused that upscale. Waiting ${mins} min before trying again…`, { untilMs: next.waitMs });
                await pacedSleep(next.waitMs);
                if (stopFlag) { log('Stopped.'); break; }
                i--; continue;
              }
              if (next.step === 'limit' || next.step === 'stillRefused' || next.step === 'giveUp') {
                const confirmed = next.step === 'limit';
                if (confirmed) hitLimit(e.message, true);
                else if (next.step === 'stillRefused') hitLimit(`Flow still refuses upscales (${e.message}), so the recorded limit looks real.`, false);
                else hitLimit(`Flow refused ${upFailStreak} upscale tries in a row (last: ${e.message}). That can be its daily limit or a temporary problem.`, false);
                if (settings.onLimit !== 'originals') { log(`Stopping this run. Nothing was marked as done, so these items will be retried; ${pausedText()}.`); deferRest(i, `Flow stopped upscaling; ${pausedText()}`); stoppedEarly = true; break; }
                log('Continuing with original quality for the rest; they stay queued for upscaling.');
                if (hadOrig) { defer(it, `Flow stopped upscaling and its original is already saved; it waits for upscaling (${pausedText()})`); log(`  ⏭ ${it.mediaId.slice(0, 8)}: its original is already saved`); continue; }
                r = await downloadItem(it, settings, log);
              } else if (e && e.defer && (tabHidden() || hiddenAt >= attemptAt) && hiddenRetries++ < 3) {
                i--; continue; // the tab was hidden mid-attempt: wait for it, then retry this picture
              } else if (e && e.defer) {
                defer(it, e.message);
                log(`  ⏭ ${it.mediaId.slice(0, 8)} deferred: ${e.message}`);
                if (e.noGrid && ++noGridStreak >= 2) { gridMissing = true; log('No usable project grid in this tab — remaining pictures are deferred. Open the project, keep the tab visible, and run again.'); }
                await pacedSleep(settings.delayMs);
                continue;
              } else if (!settings.fallbackOriginal) {
                throw e;
              } else if (hadOrig) {
                defer(it, `upscale failed (${e.message}); its original is already saved, so it stays queued for upscaling`);
                log(`  upscale failed for ${it.mediaId.slice(0, 8)}: ${e.message}; its original is already saved, so it stays queued for upscaling`);
                await pacedSleep(settings.delayMs);
                continue;
              } else {
                log(`  upscale failed for ${it.mediaId.slice(0, 8)}: ${e.message} → saving the original instead (it stays queued for upscaling)`);
                r = await downloadItem(it, settings, log); upscaleFailed = true;
              }
            }
          } else {
            activity(it.kind === 'video' ? 'Downloading the video…' : 'Downloading the original…');
            r = await downloadItem(it, settings, log);
          }
          noteSave(r, r.path || r.name);
          try { const sc = await writeSidecar(it, r, settings); noteSave(sc, sc && sc.path); } catch (e) { log(`  sidecar failed: ${e.message}`); }
          ok++; failStreak = 0;
          recordDone(done, doneKey(it.mediaId, !!r.upscaled, r.size), { name: r.path || r.name, at: Date.now(), project: it.projectId, bytes: r.bytes, upscaled: !!r.upscaled, quality: r.qualityLabel || (r.upscaled ? 'upscaled' : 'original'), upscaleFailed, noUpscale });
          const movedSpot = spotAfterSave(spots, held, it, settings, { savedKey: doneKey(it.mediaId, !!r.upscaled, r.size), noUpscale, test: !!opts.limit, at: Date.now() });
          if (movedSpot) saveSpots(spots);
          rows.push({
            savedAt: new Date().toISOString(), mediaId: it.mediaId, projectId: it.projectId || '', projectTitle: projectTitleFor(it.projectId), title: it.title || '', prompt: it.prompt || '',
            created: it.createdMs != null ? new Date(it.createdMs).toISOString() : '', kind: it.kind, model: it.model || '', quality: r.qualityLabel,
            file: r.path || r.name, bytes: r.bytes || '', flowSizeBytes: it.sizeBytes || '',
            status: (r.flowNamed ? 'saved by Flow' : (upscaleFailed ? 'original (upscale failed)' : 'saved')) + (r.fellBack ? ` without folders (Tampermonkey: ${r.fellBack.code || r.fellBack.message})` : ''),
            // A save that didn't move the spot (test, filtered or held run) must never seed one later.
            ...(movedSpot ? {} : { noSpot: true }), ...(settings.favoritesOnly ? { favoritesOnly: true } : {}),
          });
          log(`✔ ${r.path || r.name}${r.flowNamed ? '' : ` (${(r.bytes / 1024).toFixed(0)} KB${r.viaPoster ? ', preview quality' : ''}${r.native ? `, ${r.size} original` : r.upscaled ? ', upscaled' : ''}${r.fellBack ? ', no folders' : ''})`}`);
          if (looseStop) {
            log(`Stopping this run so the rest don't land loose in Downloads too (${loose} file(s) saved without folders). Fix Tampermonkey's download setting as above, then run again; what was saved counts as done.`);
            notifyUser(settings, 'Flow Bulk Downloader', 'Stopped: Tampermonkey saved files without folders. See the log.');
            stoppedEarly = true; break;
          }
        } catch (e) {
          fail++; failStreak++;
          holdSpot(held, it, settings);
          log(`✘ ${it.mediaId.slice(0, 8)} ${fmtHuman(it.createdMs)}: ${e.message}`);
          rows.push({ savedAt: new Date().toISOString(), mediaId: it.mediaId, projectId: it.projectId || '', projectTitle: projectTitleFor(it.projectId), title: it.title || '', prompt: it.prompt || '', created: it.createdMs != null ? new Date(it.createdMs).toISOString() : '', kind: it.kind, model: it.model || '', quality: '', file: '', bytes: '', status: 'failed: ' + e.message, flowSizeBytes: it.sizeBytes || '' });
          if (failStreak >= 6) { log('6 failures in a row — stopping this run so Flow is not hammered. Check the log / Diagnose, then run again.'); stoppedEarly = true; break; }
          if (failStreak >= 3) { log('3 failures in a row — pausing 2 minutes before continuing.'); activity('Pausing after 3 failures in a row…', { untilMs: 120000 }); await pacedSleep(120000); }
        }
        await pacedSleep(settings.delayMs);
      }
      if (!opts.limit) store.set('fbd.lastRun', Date.now());
      if (rows.length) {
        const m = loadManifest(); m.push(...withoutPrompts(rows)); saveManifest(m); // prompts stay out of Tampermonkey's storage
        if (settings.manifestPerRun && ok > 0) {
          const name = `manifest-${fmtStamp(runStamp)}.csv`;
          const rel = (settings.subfolder ? safeName(settings.subfolder, 80) + '/' : '') + name;
          try { const ms = await saveText(toCsv(rows, MANIFEST_COLUMNS), rel, settings, 'text/csv;charset=utf-8'); log(`Manifest saved: ${ms.path}`); } catch (e) { log(`Manifest failed: ${e.message}`); }
        }
      }
      const doneMsg = `Done: ${ok} saved, ${fail} failed${upscalesDone ? `, ${upscalesDone} upscaled` : ''}${deferred ? `, ${deferred} deferred` : ''}.`;
      log(doneMsg);
      if (deferredList.length) log('Deferred, by reason:\n' + groupDeferred(deferredList).map((g) => `  ${g.n} × ${g.reason}`).join('\n'));
      ui.finish(stopFlag ? 'Stopped. ' + doneMsg : doneMsg, { ok, fail, deferred }, Object.assign({ upscales: upscalesDone, handled: ok + fail, n: keep.length, reachedEnd: !stopFlag && !stoppedEarly }, barContext()));
      if (!opts.limit && (ok || fail)) notifyUser(settings, 'Flow Bulk Downloader', `Done: ${ok} saved, ${fail} failed${deferred ? `, ${deferred} deferred` : ''}.`);
    } catch (e) {
      log(`Error: ${e.message}`);
      ui.finish(`Error: ${e.message}`);
    } finally {
      if (lockTimer) { clearInterval(lockTimer); dropRunLock(); }
      running = false;
      ui.setRunning(false);
    }
  }
  const MANIFEST_COLUMNS = ['savedAt', 'mediaId', 'projectId', 'projectTitle', 'title', 'prompt', 'created', 'kind', 'model', 'quality', 'file', 'bytes', 'status', 'flowSizeBytes'];

  /** From/To as shown in the confirm prompts. */
  function rangeText(settings) {
    const since = localInputToMs(settings.sinceLocal), until = localInputToMs(settings.untilLocal);
    return `${since != null ? 'from ' + fmtHuman(since) : 'from the start'} ${until != null ? 'to ' + fmtHuman(until) : 'up to now'}`;
  }
  function qualityText(settings) {
    const q = (kind) => (wantsUpscale(kind, settings) ? `upscaled ${pickUpscaleSize(kind, settings)}` : 'original');
    return [settings.images && `pictures ${q('image')}`, settings.videos && `videos ${q('video')}`].filter(Boolean).join(', ') || 'the chosen quality';
  }
  // Both go by From/To (2026-10-28: marking a whole project once covered weeks of pictures that had
  // never been saved in 2K, and there was no way to take it back).
  async function markAllDone(settings, log) {
    const s = await scan(settings, log);
    const f = filterItems(s.items, settings, { ignoreDone: true });
    const n = markItemsDone(f.keep, settings);
    log(`Marked ${n} item(s) ${rangeText(settings)} as already downloaded.`);
  }
  /** Hand marks: adds a "marked as done" entry at the chosen quality where there is none. Returns how many. */
  function markItemsDone(items, settings) {
    const done = loadDone();
    let n = 0;
    for (const it of items) {
      const k = markKey(it, settings);
      if (!done[k]) { done[k] = { name: '(marked as done manually)', at: Date.now(), project: it.projectId, bytes: 0, upscaled: upscalable(it, settings), upscaleFailed: false, manual: true }; n++; }
    }
    saveDone(done);
    return n;
  }
  /** Picked by hand in the Scan list, so real saves are removed too (at the chosen quality only). */
  function markItemsNotDone(items, settings) {
    const done = loadDone();
    let n = 0;
    for (const it of items) { const k = markKey(it, settings); if (done[k]) { delete done[k]; n++; } }
    saveDone(done);
    const spots = loadSpots();
    rewindSpots(spots, items, settings);
    saveSpots(spots);
    return n;
  }
  /** Removes the "marked as done manually" entries at the chosen quality for items in From/To.
   *  Files the script really saved stay in the history. */
  async function unmarkManual(settings, log) {
    const s = await scan(settings, log);
    const f = filterItems(s.items, settings, { ignoreDone: true });
    const done = loadDone(), freed = [];
    for (const it of f.keep) {
      const k = markKey(it, settings);
      if (done[k] && done[k].manual) { delete done[k]; freed.push(it); }
    }
    saveDone(done);
    const spots = loadSpots(), n = freed.length;
    rewindSpots(spots, freed, settings);
    saveSpots(spots);
    log(`Removed ${n} hand mark(s) ${rangeText(settings)}. Those items will be offered again; files the script saved are still counted.`);
  }

  function buildBackup(settings) {
    return {
      app: 'flow-bulk-downloader', version: VERSION, exportedAt: new Date().toISOString(),
      settings, done: loadDone(), spots: loadSpots(), projects: loadProjects(), upscaleLog: loadUpscaleLog(), manifest: loadManifest(), learned: loadLearned(),
      lastRun: store.get('fbd.lastRun', null), upscaleLimitAt: store.get('fbd.upscaleLimitAt', 0), flowLimits: store.get('fbd.flowLimits', []),
    };
  }
  function restoreBackup(b) {
    if (!b || b.app !== 'flow-bulk-downloader') throw new Error('not a Flow Bulk Downloader backup file');
    if (b.settings) saveSettings(Object.assign({}, DEFAULT_SETTINGS, b.settings));
    if (b.done) saveDone(Object.assign({}, loadDone(), b.done));
    if (b.spots) saveSpots(Object.assign({}, b.spots, loadSpots()));
    if (b.projects) saveProjects(Object.assign({}, loadProjects(), b.projects));
    if (Array.isArray(b.upscaleLog)) saveUpscaleLog(uniq(loadUpscaleLog().concat(b.upscaleLog)));
    if (Array.isArray(b.manifest)) { const seen = new Set(loadManifest().map((r) => r.savedAt + '|' + r.mediaId + '|' + r.quality)); const m = loadManifest(); for (const r of b.manifest) { const k = r.savedAt + '|' + r.mediaId + '|' + r.quality; if (!seen.has(k)) { m.push(r); seen.add(k); } } m.sort((a, c) => String(a.savedAt).localeCompare(String(c.savedAt))); saveManifest(m); }
    if (b.learned) saveLearned(Object.assign({}, loadLearned(), b.learned));
    if (b.lastRun) store.set('fbd.lastRun', Math.max(store.get('fbd.lastRun', 0) || 0, b.lastRun));
    if (b.upscaleLimitAt) store.set('fbd.upscaleLimitAt', Math.max(store.get('fbd.upscaleLimitAt', 0) || 0, b.upscaleLimitAt));
    if (Array.isArray(b.flowLimits)) { const have = store.get('fbd.flowLimits', []), at = new Set(have.map((x) => x.at)); store.set('fbd.flowLimits', have.concat(b.flowLimits.filter((x) => x && x.count && !at.has(x.at))).sort((a, c) => a.at - c.at).slice(-10)); }
  }

  function buildDiagnostics(settings) {
    const wiz = getWiz();
    const rpcids = {};
    for (const u of observedBatchUrls()) { try { const r = new URL(u).searchParams.get('rpcids'); if (r) rpcids[r] = (rpcids[r] || 0) + 1; } catch (e) { /* ignore */ } }
    const tiles = document.querySelectorAll(TILE_SELECTOR);
    const out = {
      generatedAt: new Date().toISOString(), scriptVersion: VERSION, page: location.origin + location.pathname,
      session: { hasAt: !!wiz.at, hasSid: !!wiz.sid, bl: wiz.bl },
      batchPaths: candidateBatchPaths(), workingBatchPath, rpcidsObservedOnPage: rpcids,
      settings: Object.assign({}, settings, { extraProjects: parseExtraProjects(settings.extraProjects) }),
      learned: loadLearned(), learnSamples: { net: netSamples.slice(-40), clicks: clickSamples.slice(-20) },
      upscalesLast24h: upscalesLast24h(),
      ui: { tileCount: tiles.length, thumbnailCount: document.querySelectorAll('img[src*="/asb/"]').length, sampleTile: tiles[0] ? tiles[0].outerHTML.slice(0, 2000).replace(/(src|href|srcset)="[^"]*"/g, '$1="<redacted>"') : null, lastMenuTexts, recentToasts: toastLog.slice(-10) },
      lastScan: null,
    };
    if (lastScan) {
      out.lastScan = {
        at: new Date(lastScan.at).toISOString(),
        perProject: lastScan.perProject.map((p) => ({ projectId: p.projectId, count: p.count, source: p.source, stats: p.stats, rawSample: redactSample(p.rawSample) })),
        itemsSample: lastScan.items.slice(0, 25).map((i) => ({ mediaId: i.mediaId, kind: i.kind, title: i.title, createdMs: i.createdMs, createdSource: i.createdSource, sizeBytes: i.sizeBytes, status: i.status, model: i.model, hasRecord: i.hasRecord, inGrid: i.inGrid, favorite: i.favorite, urlKinds: { content: i.urls.content.map((u) => u.split('?')[0].replace(/\/[^/]+$/, '/<id>')), poster: i.urls.poster.length } })),
      };
    }
    return out;
  }
  function redactSample(raw) {
    if (raw == null) return null;
    const trim = (n, depth) => {
      if (depth > 9) return '…';
      if (Array.isArray(n)) return n.slice(0, 6).map((c) => trim(c, depth + 1)).concat(n.length > 6 ? [`…+${n.length - 6} more`] : []);
      return redact(n);
    };
    return trim(raw, 0);
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  // flow.google.com sends `require-trusted-types-for 'script'`, so assigning a plain string to
  // innerHTML throws. All UI markup goes through setHTML(): a Trusted Types policy when one can be
  // created, otherwise a tiny builder that creates the (script-free, self-authored) markup node by node.
  const TT_POLICY = (() => {
    try {
      const tt = window.trustedTypes;
      if (tt && typeof tt.createPolicy === 'function') return tt.createPolicy('flow-bulk-downloader', { createHTML: (s) => s });
    } catch (_) { /* policy names restricted by CSP: use the builder */ }
    return null;
  })();

  const VOID_TAGS = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
  const RAW_TAGS = /^(style|textarea|title)$/i;
  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
      const k = e.toLowerCase();
      if (k[0] === '#') { const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[k];
    });
  }
  function buildFromHtml(parent, html) {
    while (parent.firstChild) parent.removeChild(parent.firstChild);
    const tagRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*\/?>/g;
    const attrRe = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    const stack = [parent];
    const top = () => stack[stack.length - 1];
    let last = 0, m;
    while ((m = tagRe.exec(html))) {
      if (m.index > last) top().appendChild(document.createTextNode(decodeEntities(html.slice(last, m.index))));
      last = tagRe.lastIndex;
      if (m[0].startsWith('<!--')) continue;
      if (m[1]) { // closing tag: pop back to the matching element
        const name = m[1].toLowerCase();
        for (let i = stack.length - 1; i > 0; i--) if (stack[i].localName === name) { stack.length = i; break; }
        continue;
      }
      const el = document.createElement(m[2]);
      let a; attrRe.lastIndex = 0;
      while ((a = attrRe.exec(m[3] || ''))) el.setAttribute(a[1], decodeEntities(a[2] ?? a[3] ?? a[4] ?? ''));
      top().appendChild(el);
      if (VOID_TAGS.test(m[2])) continue;
      if (RAW_TAGS.test(m[2])) { // contents are text up to the closing tag
        const close = html.toLowerCase().indexOf(`</${m[2].toLowerCase()}`, last);
        const end = close < 0 ? html.length : close;
        const text = html.slice(last, end);
        el.textContent = /^style$/i.test(m[2]) ? text : decodeEntities(text);
        const gt = close < 0 ? html.length : html.indexOf('>', close) + 1;
        last = tagRe.lastIndex = gt;
        continue;
      }
      stack.push(el);
    }
    if (last < html.length) top().appendChild(document.createTextNode(decodeEntities(html.slice(last))));
  }
  function setHTML(el, html) {
    if (TT_POLICY) { el.innerHTML = TT_POLICY.createHTML(html); return; }
    try { el.innerHTML = html; } catch (_) { buildFromHtml(el, html); }
  }

  function mountUI() {
    if (document.getElementById('fbd-host')) return;
    const host = document.createElement('div');
    host.id = 'fbd-host';
    host.style.cssText = 'position:fixed;z-index:2147483646;right:16px;bottom:16px;';
    document.documentElement.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    const onLabs = location.hostname === 'labs.google';

    setHTML(root, `
      <style>
        :host { all: initial; --bg:#1e1f22; --bg2:#26272b; --field:#2f3034; --line:#3c4043; --text:#e8eaed; --muted:#9aa0a6; --accent:#8ab4f8; --blue:#1a73e8; --ok:#81c995; --bad:#f28b82; --warn:#fdd663; }
        * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; font-size: 13px; color: var(--text); }
        [hidden] { display:none !important; }
        .fab { display:none; background:var(--blue); color:#fff; border:none; border-radius:999px; padding:10px 14px; cursor:pointer; box-shadow:0 2px 10px rgba(0,0,0,.4); font-weight:600; touch-action:none; user-select:none; }
        .fab.on { display:inline-flex; gap:6px; align-items:center; }
        .fab .badge { background:#fff; color:var(--blue); }
        .panel { display:none; flex-direction:column; width:440px; max-width:calc(100vw - 32px); max-height:min(640px, calc(100vh - 32px)); background:var(--bg); border:1px solid var(--line); border-radius:12px; box-shadow:0 8px 30px rgba(0,0,0,.6); overflow:hidden; }
        .panel.on { display:flex; }
        .head, .miniHead { display:flex; align-items:center; gap:8px; padding:8px 8px 8px 12px; cursor:grab; user-select:none; touch-action:none; }
        .head:active, .miniHead:active { cursor:grabbing; }
        .title { font-weight:600; font-size:14px; flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .ver { color:var(--muted); font-weight:400; font-size:11px; }
        .icon { background:none; border:none; color:var(--muted); cursor:pointer; font-size:15px; padding:2px 6px; border-radius:6px; }
        .icon:hover { background:var(--field); color:var(--text); }
        .chips { display:flex; flex-wrap:wrap; gap:4px; padding:0 12px 8px; }
        .chip { background:var(--bg2); border:1px solid var(--line); border-radius:999px; padding:2px 8px; font-size:11.5px; color:#c4c7c5; max-width:100%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .chip.ok { color:var(--ok); } .chip.warn { color:var(--warn); }
        .alert { margin:0 12px 8px; padding:6px 8px; border-radius:8px; background:rgba(253,214,99,.1); border:1px solid rgba(253,214,99,.35); color:var(--warn); font-size:12px; }
        .tabs { display:flex; gap:2px; padding:0 8px; border-bottom:1px solid var(--line); }
        .tab { background:none; border:none; border-bottom:2px solid transparent; color:var(--muted); padding:7px 10px; cursor:pointer; font-weight:600; }
        .tab.on { color:var(--accent); border-bottom-color:var(--accent); }
        .body { overflow:auto; padding:10px 12px 12px; flex:1; min-height:0; }
        .pane { display:none; } .pane.on { display:block; }
        .field { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; margin:0 0 8px; }
        .lbl { color:var(--muted); min-width:56px; }
        label { display:inline-flex; align-items:center; gap:6px; }
        .grid label { margin:3px 12px 3px 0; }
        input[type=text], input[type=number], input[type=datetime-local], select, textarea { background:var(--field); color:var(--text); border:1px solid #5f6368; border-radius:6px; padding:5px 7px; }
        input[type=checkbox], input[type=radio] { accent-color:var(--blue); }
        input[type=number] { width:70px; }
        input[type=text].wide { width:200px; }
        textarea { width:100%; min-height:44px; resize:vertical; }
        .seg { display:inline-flex; border:1px solid #5f6368; border-radius:8px; overflow:hidden; }
        .seg label { gap:0; position:relative; }
        .seg input { position:absolute; opacity:0; pointer-events:none; }
        .seg span { padding:5px 12px; cursor:pointer; color:#c4c7c5; }
        .seg input:checked + span { background:var(--blue); color:#fff; }
        .seg input:focus-visible + span { outline:2px solid var(--accent); outline-offset:-2px; }
        .hint { color:var(--muted); font-size:12px; margin:-2px 0 10px; }
        .actions { display:flex; gap:6px; margin:4px 0 10px; }
        .btn { background:var(--field); border:1px solid #5f6368; color:var(--text); border-radius:6px; padding:6px 10px; cursor:pointer; }
        .btn:hover:not(:disabled) { border-color:#80868b; }
        .btn.primary { background:var(--blue); border-color:var(--blue); color:#fff; font-weight:600; flex:1; }
        .btn.danger { border-color:#d93025; color:var(--bad); }
        .actions .btn.danger { flex:1; font-weight:600; }
        .btn.sm { padding:3px 8px; font-size:12px; }
        .btn:disabled { opacity:.5; cursor:not-allowed; }
        input:disabled, select:disabled, textarea:disabled, .seg input:disabled + span { opacity:.55; cursor:not-allowed; }
        label:has(> input:disabled) { color:var(--muted); }
        .btns { display:flex; gap:6px; flex-wrap:wrap; margin:6px 0; }
        .card { background:var(--bg2); border:1px solid var(--line); border-radius:10px; padding:10px; margin:0 0 8px; }
        .cardTop { margin-bottom:2px; }
        .card.idle .cardTop { display:none; }
        .card.idle .lines > div:first-child { margin-top:0; }
        .barRow + .barRow { margin-top:8px; }
        .barHead { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-bottom:3px; font-size:12px; }
        .barHead .barName { font-weight:600; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .pct { color:var(--muted); font-size:12px; min-width:32px; text-align:right; white-space:nowrap; }
        .bar { flex:1; height:6px; background:var(--line); border-radius:3px; overflow:hidden; }
        .bar > div { height:100%; background:var(--blue); width:0; transition:width .3s; }
        .bar.folder > div { background:var(--ok); }
        .lines > div { margin-top:4px; }
        .lines .item { font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .lines .step { color:var(--accent); }
        .lines .eta, .lines .tally { color:var(--muted); font-size:12px; }
        .lines .msg { white-space:pre-wrap; color:#c4c7c5; }
        .tip { color:var(--muted); font-size:11.5px; margin:0 0 8px; }
        .link { background:none; border:none; color:var(--accent); cursor:pointer; padding:0 2px; font-size:11.5px; }
        details { border:1px solid var(--line); border-radius:8px; padding:6px 10px; margin:0 0 8px; }
        summary { color:#c4c7c5; cursor:pointer; font-weight:600; padding:2px 0; display:flex; align-items:center; gap:6px; list-style:none; }
        summary::-webkit-details-marker { display:none; }
        summary::before { content:'▸'; color:var(--muted); width:10px; }
        details[open] > summary::before { content:'▾'; }
        summary .sum { color:var(--muted); font-weight:400; font-size:11.5px; margin-left:auto; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:60%; }
        .row { display:flex; flex-wrap:wrap; gap:6px 12px; align-items:center; margin:5px 0; }
        .badge { background:var(--blue); color:#fff; border-radius:999px; padding:0 6px; font-size:11px; font-weight:600; }
        .log { background:#111; border:1px solid var(--line); border-radius:6px; padding:6px; margin-top:6px; height:160px; overflow:auto; font-family: ui-monospace, Consolas, monospace; font-size:11.5px; white-space:pre-wrap; }
        .items { max-height:170px; overflow:auto; font-size:12px; margin-top:6px; }
        .items div { padding:2px 0; border-bottom:1px solid #2a2b2e; }
        .items.picking { max-height:300px; }
        .items .pick { display:flex; align-items:center; gap:8px; padding:3px 0; border-bottom:1px solid #2a2b2e; cursor:pointer; }
        .items .pick input { flex:none; margin:0; }
        .items .pick img, .items .pick .noimg { width:36px; height:36px; flex:none; object-fit:cover; border-radius:4px; background:var(--field); }
        .items .pick.off { opacity:.45; }
        .items .pick .why { display:block; color:var(--warn); font-size:11.5px; }
        .items .pick .tag { color:var(--ok); }
        .items .reasons { color:#c4c7c5; padding:2px 0 6px; }
        .items .reasons div { border:none; padding:1px 0; }
        .lines .link { font-size:12px; padding:0; }
        .items .pickBar { position:sticky; top:0; z-index:1; display:flex; gap:6px; align-items:center; flex-wrap:wrap; background:var(--bg); padding:2px 0 6px; border-bottom:none; }
        .projects { max-height:120px; overflow:auto; }
        .projects label { display:flex; }
        .muted { color:var(--muted); }
        .note { color:var(--muted); font-size:12px; margin:6px 0 2px; }
        .warn { color:var(--warn); }
        h4 { margin:12px 0 4px; font-size:11.5px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); }
        h4:first-child { margin-top:0; }
        .learned { background:#1b1f24; border:1px dashed #5f6368; border-radius:6px; padding:6px; margin-top:6px; font-family: ui-monospace, Consolas, monospace; font-size:11.5px; white-space:pre-wrap; }
        .mini { display:none; width:320px; max-width:calc(100vw - 32px); background:var(--bg); border:1px solid var(--line); border-radius:12px; box-shadow:0 8px 30px rgba(0,0,0,.6); padding-bottom:10px; }
        .mini.on { display:block; }
        .mini .miniHead { padding:6px 6px 6px 12px; }
        .mini .title { font-size:13px; }
        .miniBar { display:flex; align-items:center; gap:8px; padding:0 12px; }
        .miniBar[hidden] { display:none; }
        .miniBar + .miniBar { margin-top:3px; }
        .miniBar .bar { height:4px; }
        .miniBar .barTag { color:var(--muted); font-size:11.5px; width:38px; flex:none; }
        .mini .lines { padding:0 12px; }
      </style>
      <div class="panel" id="panel">
        <div class="head" id="dragPanel" title="Drag to move · double-click to put it back in the corner">
          <div class="title">⬇ Flow Export <span class="ver">v${VERSION}</span></div>
          <button class="icon" id="minimize" title="Shrink to the small progress card" hidden>▁</button>
          <button class="icon" id="close" title="Close">✕</button>
        </div>
        <div class="chips" id="status"></div>
        <div class="alert" id="statusWarn" hidden></div>
        ${onLabs ? '<div class="alert">This page is the old labs.google Flow. Open <b>https://flow.google.com</b> and use the tool there.</div>' : ''}
        <div class="tabs">
          <button class="tab on" data-tab="main">Download</button>
          <button class="tab" data-tab="options">Options</button>
          <button class="tab" data-tab="tools">Tools</button>
        </div>
        <div class="body">
          <div class="alert" id="lockNote" hidden>🔒 Settings are locked while a run is going; the run uses what was set when it started. Press Stop to change them.</div>
          <section class="pane on" data-pane="main">
            <div class="field">
              <span class="lbl">From</span><input type="datetime-local" id="since">
            </div>
            <div class="field">
              <span class="lbl">To</span><input type="datetime-local" id="until"><span class="muted">empty = up to now</span>
            </div>
            <div class="field">
              <span class="lbl"></span>
              <label title="Each project picks up after the last picture really saved at the chosen quality. A From later than that still applies. Projects with no last saved picture yet go by From. Ignored with Favorites only (Options → Filters)."><input type="checkbox" id="fromLastSaved"> Start from last saved</label>
            </div>
            <div class="hint" id="spotLine" style="white-space:pre-line" hidden></div>
            <div class="field">
              <span class="lbl">Get</span>
              <label><input type="checkbox" id="images"> Pictures</label>
              <label><input type="checkbox" id="videos"> Videos</label>
              <label title="Leave out files that are already in the download history"><input type="checkbox" id="skipDone"> Skip already saved</label>
            </div>
            <div class="field" id="qPicRow">
              <span class="lbl">Pictures</span>
              <div class="seg">
                <label><input type="radio" name="quality" value="original" id="qOriginal"><span>Original</span></label>
                <label><input type="radio" name="quality" value="upscaled" id="qUpscaled"><span id="qUpLabel">Upscaled</span></label>
              </div>
            </div>
            <div class="field" id="qVidRow">
              <span class="lbl">Videos</span>
              <div class="seg">
                <label><input type="radio" name="vquality" value="original" id="vqOriginal"><span>Original</span></label>
                <label><input type="radio" name="vquality" value="upscaled" id="vqUpscaled"><span id="vqUpLabel">Upscaled</span></label>
              </div>
            </div>
            <div class="hint" id="qualityHint"></div>
            <div class="actions">
              <button class="btn" id="scan" title="List what would be downloaded, without downloading anything">Scan</button>
              <button class="btn primary" id="download">Download</button>
              <button class="btn danger" id="stop" disabled hidden>■ Stop</button>
              <button class="btn" id="test1" title="Download only the newest matching item, to check everything works">Test 1</button>
            </div>
            <div class="card idle" id="card">
              <div class="cardTop">
                <div class="barRow" id="pRunRow"><div class="barHead"><span class="barName" id="pRunName"></span><span class="pct" id="pPct"></span></div><div class="bar"><div id="barfill"></div></div></div>
                <div class="barRow" id="pFolderRow" hidden><div class="barHead"><span class="barName" id="pFolderName"></span><span class="pct" id="pFolderPct"></span></div><div class="bar folder"><div id="pFolderFill"></div></div></div>
              </div>
              <div class="lines" id="progress"></div>
            </div>
            <div class="tip" id="popupTip">Chrome's download pop-up can cover this panel. To turn it off: Chrome Settings → Downloads → turn off "Show downloads when they're done". Files still save normally. <button class="link" id="tipHide">Hide</button></div>
            <details id="deferBox" hidden><summary><span id="deferHead">Deferred</span><span class="sum">not saved; the next run tries them again</span></summary><div class="items" id="deferItems"></div></details>
            <details id="itemsBox"><summary><span id="itemsHead">Matching items</span></summary><div class="items" id="items"><span class="muted">Scan to see matching items here.</span></div></details>
            <details id="logBox"><summary>Log <span class="badge" id="logBadge" hidden></span><span class="sum"><button class="link" id="copyLog" title="Copy the log to the clipboard">Copy</button></span></summary><div class="log" id="log"></div></details>
          </section>

          <section class="pane" data-pane="options">
            <details open>
              <summary>Filters <span class="sum" id="sumFilters"></span></summary>
              <div class="row grid">
                <label title="Only the pictures and videos with a filled heart in Flow's grid. Start from last saved doesn't apply, so a picture you heart later is still found; Skip already saved still skips what's saved."><input type="checkbox" id="favoritesOnly"> Favorites only: just what you've hearted in Flow</label>
                <label><input type="checkbox" id="undated"> Include items with no date</label>
              </div>
              <div class="row">
                <label>Prompt contains <input type="text" id="kwInc" class="wide" placeholder="cat, sunset, /regex/"></label>
                <label>but not <input type="text" id="kwExc" class="wide" placeholder="test, draft"></label>
              </div>
              <div class="row">
                <label>Model contains <input type="text" id="modelFilter" placeholder="e.g. NARWHAL"></label>
              </div>
              <div class="row grid">
                <label><input type="checkbox" id="excludeUploads"> Leave out my uploaded reference images (experimental)</label>
                <label><input type="checkbox" id="includeEditVersions"> Include earlier versions of edited pictures (stacked under the newest one in the grid; saved at original quality)</label>
                <label><input type="checkbox" id="includeReferences"> Include reference images used in prompts that aren't in the grid (saved at original quality)</label>
                <label><input type="checkbox" id="includeTrash"> Include pictures in the project's Trash, and deleted ones Flow still lists (saved at original quality)</label>
              </div>
            </details>

            <details>
              <summary>Upscaling <span class="sum" id="sumUpscale"></span></summary>
              <div class="row">
                <label>Picture size <input type="text" id="imageUpscale" list="fbd-res" size="5"><datalist id="fbd-res"><option value="2K"><option value="4K"><option value="1K"></datalist></label>
                <label>Video size <input type="text" id="videoUpscale" list="fbd-vres" size="5"><datalist id="fbd-vres"><option value="1080p"><option value="4K"></datalist></label>
                <label title="After each upscale the run waits a random time between these two numbers. Set both the same for a fixed pause.">Pause between <input type="number" id="upscalePause" min="0" step="1"> and <input type="number" id="upscalePauseMax" min="0" step="1"> s</label>
              </div>
              <div class="row">
                <label>Max per run <input type="number" id="maxUpscales" min="0" step="1" title="0 = no cap"></label>
                <label>Daily cap <input type="number" id="dailyCap" min="0" step="1" title="0 = use the limit learned from Flow; otherwise stop before Flow refuses, and use this number for time estimates"></label>
              </div>
              <div class="row">
                <label>On the daily limit <select id="onLimit"><option value="stop">stop the run</option><option value="originals">continue with originals</option></select></label>
                <label>and pause upscaling for <input type="number" id="limitPause" min="1" step="1"> h</label>
              </div>
              <div class="row grid">
                <label><input type="checkbox" id="fallbackOriginal"> If an upscale fails, save the original meanwhile (it stays queued for upscaling)</label>
              </div>
              <div class="row"><button class="btn sm" id="resetLimit" title="Forget that the daily limit was hit">Reset limit pause</button></div>
              <div class="note">Upscaled mode drives Flow's own Download menu one picture or video at a time, waits for each file, and watches Flow's messages for "upscale failed" or the daily limit. Two failed upscales in a row, or greyed-out upscale entries, also count as the daily limit. Keep the project open and the tab visible. Items it cannot reach are deferred to the next run. Video upscales take longer, so they get three times the upscale timeout. When Flow stops a run at its limit, the script remembers how many upscales Flow allowed in the 24 h before, and Scan and the progress card use that number to tell you when a run will hit the limit. A Daily cap you set wins over it.</div>
            </details>

            <details>
              <summary>Projects <span class="sum" id="sumProjects"></span></summary>
              <div class="row">
                <label><input type="radio" name="scope" value="current" id="scopeCurrent"> This project only</label>
                <label><input type="radio" name="scope" value="selected" id="scopeSelected"> Selected projects</label>
                <button class="btn sm" id="refreshProjects" title="Re-read project links from this page">Refresh list</button>
              </div>
              <div class="projects" id="projects"></div>
              <div class="note">Projects are found from links on the Flow home page and from project pages you visit. You can also paste project URLs or IDs:</div>
              <textarea id="extra" placeholder="https://flow.google.com/project/xxxxxxxx-xxxx-…  (one per line)"></textarea>
            </details>

            <details>
              <summary>Saving &amp; folders <span class="sum" id="sumSaving"></span></summary>
              <div class="row">
                <label>Save with <select id="mode"><option value="browser">Browser download (simple)</option><option value="tampermonkey">Tampermonkey (folders, completion signal)</option></select></label>
              </div>
              <div class="row">
                <label>Base folder <input type="text" id="subfolder" size="14"></label>
                <label title="Upscaled copies go into Upscaled2K (or Upscaled4K, Upscaled1080p...), original pictures into Original1K, original clips into Original. The project and month folders, if ticked, sit inside."><input type="checkbox" id="folderBySize"> Folder per size</label>
                <label><input type="checkbox" id="folderByProject"> Folder per project</label>
                <label><input type="checkbox" id="folderByMonth"> Folder per month</label>
              </div>
              <div class="row">
                <label title="The title is Flow's short title for the picture, not the full prompt; the prompt goes in the sidecar.">File name <select id="namePattern"><option value="date-title-id">date - title - id</option><option value="title-date-id">title - date - id</option></select></label>
                <label>Prompt sidecar <select id="sidecar"><option value="none">none</option><option value="txt">.txt next to each file</option><option value="json">.json next to each file</option></select></label>
              </div>
              <div class="row grid">
                <label><input type="checkbox" id="manifestPerRun"> CSV manifest after each run</label>
                <label><input type="checkbox" id="poster"> Preview-quality fallback if there is no original</label>
              </div>
              <div class="row">
                <label>Delay between items <input type="number" id="delay" min="0" step="100"> ms</label>
              </div>
              <div class="note">Folders need Save with → Tampermonkey, and in Tampermonkey's own settings (Dashboard → Settings, Config mode Advanced → Downloads BETA) Download Mode → Browser API with the downloads permission confirmed, and jpg png webp mp4 txt json csv in Whitelisted File Extensions. Its Native mode can't make folders. In browser mode everything, sidecars too, lands flat in your Downloads folder. A run stops if Tampermonkey saves files without their folders.</div>
            </details>

            <details>
              <summary>Automation <span class="sum" id="sumAuto"></span></summary>
              <div class="row">
                <label>Auto-check every <input type="number" id="auto" min="0" step="1"> min while this tab is open (0 = off)</label>
              </div>
              <div class="row">
                <label>Run on page load if the last run is older than <input type="number" id="runOnLoad" min="0" step="1"> h (0 = off)</label>
              </div>
              <div class="row">
                <label>Auto project (for Upscaled mode) <input type="text" id="autoProject" class="wide" placeholder="project URL or id"></label>
              </div>
              <div class="row grid">
                <label><input type="checkbox" id="notify"> Desktop notifications</label>
              </div>
              <div class="note">For unattended daily runs, schedule Chrome to open Flow each morning (see <code>schedule/Register-FlowTask.ps1</code> in the repo) and set "Run on page load". On the home page the auto project is opened first so Upscaled mode has a grid to work with.</div>
            </details>

            <details>
              <summary>Panel <span class="sum" id="sumPanel"></span></summary>
              <div class="row grid">
                <label><input type="checkbox" id="showFab"> Show the round ⬇ Flow Export button</label>
              </div>
              <div class="note"><b>Alt+Shift+F</b> opens and closes the panel at any time, and Tampermonkey's menu (its icon in Chrome's toolbar) has <b>Open Flow Export</b>. With the button hidden, the small run card still shows during downloads.</div>
            </details>
          </section>

          <section class="pane" data-pane="tools">
            <h4>History</h4>
            <div class="btns">
              <button class="btn" id="markDone" title="Mark everything in the selected projects between From and To as downloaded at the chosen quality, so runs skip it">Mark all current as done</button>
              <button class="btn" id="unmarkDone" title="Undo Mark all current as done for items between From and To at the chosen quality. Files the script saved stay counted">Undo marks in range</button>
              <button class="btn" id="clear" title="Forget which files were already downloaded">Clear history</button>
            </div>
            <h4>Export &amp; backup</h4>
            <div class="btns">
              <button class="btn" id="exportCsv">Manifest (CSV)</button>
              <button class="btn" id="exportJson">Manifest (JSON)</button>
              <button class="btn" id="backup" title="Settings and download history">Export backup</button>
              <button class="btn" id="restore">Import backup…</button>
              <input type="file" id="restoreFile" accept=".json,application/json" style="display:none">
            </div>
            <h4>Troubleshooting</h4>
            <div class="btns">
              <button class="btn" id="diag" title="Export a redacted JSON of what Flow returned, for troubleshooting">Diagnose</button>
              <button class="btn" id="credits" title="Ask Flow for your credit balance">Check credits</button>
            </div>
            <details>
              <summary>Learn from my clicks</summary>
              <div class="row grid">
                <label><input type="checkbox" id="learnMode"> Watch Flow's traffic and menus while I download one picture by hand</label>
              </div>
              <div class="learned" id="learnedBox">Nothing learned yet.</div>
              <div class="btns">
                <button class="btn sm" id="refreshLearned">Refresh learned</button>
                <button class="btn sm" id="applyLearned">Apply learned to Advanced</button>
              </div>
            </details>
            <details>
              <summary>Advanced (RPC ids &amp; labels)</summary>
              <div class="row">
                <label>Listing RPC <input type="text" id="rpcListing" size="7"></label>
                <label>Alt listing <input type="text" id="rpcListingAlt" size="7"></label>
              </div>
              <div class="row">
                <label>Media RPC <input type="text" id="rpcMedia" size="7"></label>
                <label>Credits RPC <input type="text" id="rpcCredits" size="7"></label>
              </div>
              <div class="row">
                <label>Upscale RPC ids <input type="text" id="rpcUpscale" class="wide" placeholder="comma-separated"></label>
              </div>
              <div class="row">
                <label>Download menu label <input type="text" id="downloadLabel" size="10"></label>
                <label>Upscale label contains <input type="text" id="upscaleLabel" size="8"></label>
              </div>
              <div class="row">
                <label>Options button label (regex) <input type="text" id="optionsLabel" class="wide"></label>
                <label>Upscale timeout <input type="number" id="upscaleTimeout" min="10" step="10"> s</label>
              </div>
              <div class="note">Google renames these with frontend builds. Use Learn mode to discover the current values, or send a Diagnose file.</div>
            </details>
          </section>
        </div>
      </div>
      <div class="mini" id="mini">
        <div class="miniHead" id="dragMini" title="Drag to move · double-click to put it back in the corner">
          <div class="title">⬇ Flow Export <span class="ver" id="mCount"></span></div>
          <button class="icon" id="expand" title="Open the full panel">⤢</button>
          <button class="btn danger sm" id="mStop">■ Stop</button>
        </div>
        <div class="miniBar" id="mRunRow"><span class="barTag">Run</span><div class="bar"><div id="mBar"></div></div><span class="pct" id="mPct"></span></div>
        <div class="miniBar" id="mFolderRow" hidden><span class="barTag">Folder</span><div class="bar folder"><div id="mFolderFill"></div></div><span class="pct" id="mFolderPct"></span></div>
        <div class="lines" id="mLines"></div>
      </div>
      <button class="fab on" id="fab" title="Flow Bulk Downloader · drag to move">⬇ Flow Export <span class="badge" id="fabBadge" hidden></span></button>
    `);

    const $ = (id) => root.getElementById(id);
    const panel = $('panel');
    let settings = loadSettings();
    if (!settings.sinceLocal) settings.sinceLocal = msToLocalInput(Date.now() - 7 * 86400000);

    const logEl = $('log');
    const logBox = $('logBox');
    let unseenLog = 0;
    const log = (msg) => {
      const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
      logEl.textContent += (logEl.textContent ? '\n' : '') + line;
      logEl.scrollTop = logEl.scrollHeight;
      if (/^\s*(✘|⏭|⚠|Error)/.test(msg)) logBox.open = true; // problems open the log on their own
      if (!logBox.open) { unseenLog++; $('logBadge').textContent = unseenLog > 99 ? '99+' : String(unseenLog); $('logBadge').hidden = false; }
      try { console.log('[FlowBulk]', msg); } catch (e) { /* ignore */ }
    };
    logBox.addEventListener('toggle', () => { if (logBox.open) { unseenLog = 0; $('logBadge').hidden = true; logEl.scrollTop = logEl.scrollHeight; } });

    const FIELDS = {
      sinceLocal: 'since', untilLocal: 'until', images: 'images', videos: 'videos', includeUndated: 'undated', skipDone: 'skipDone', fromLastSaved: 'fromLastSaved',
      keywordInclude: 'kwInc', keywordExclude: 'kwExc', modelFilter: 'modelFilter', excludeUploads: 'excludeUploads', includeEditVersions: 'includeEditVersions', includeReferences: 'includeReferences', includeTrash: 'includeTrash', favoritesOnly: 'favoritesOnly',
      imageUpscale: 'imageUpscale', videoUpscale: 'videoUpscale', upscaleLabel: 'upscaleLabel', upscaleTimeoutSec: 'upscaleTimeout', fallbackOriginal: 'fallbackOriginal',
      upscalePauseMinSec: 'upscalePause', upscalePauseMaxSec: 'upscalePauseMax', maxUpscalesPerRun: 'maxUpscales', dailyUpscaleCap: 'dailyCap', onLimit: 'onLimit', limitPauseHours: 'limitPause',
      extraProjects: 'extra', downloadMode: 'mode', subfolder: 'subfolder', folderBySize: 'folderBySize', folderByProject: 'folderByProject', folderByMonth: 'folderByMonth', namePattern: 'namePattern',
      sidecar: 'sidecar', manifestPerRun: 'manifestPerRun', allowPosterFallback: 'poster', delayMs: 'delay',
      autoMinutes: 'auto', runOnLoadHours: 'runOnLoad', autoProjectId: 'autoProject', notify: 'notify', showFab: 'showFab', learnMode: 'learnMode',
      rpcListing: 'rpcListing', rpcListingAlt: 'rpcListingAlt', rpcMedia: 'rpcMedia', rpcCredits: 'rpcCredits', rpcUpscaleIds: 'rpcUpscale', downloadLabel: 'downloadLabel', optionsLabel: 'optionsLabel',
    };
    const NUMERIC = { upscaleTimeoutSec: [10, 120], upscalePauseMinSec: [0, 3], upscalePauseMaxSec: [0, 5], maxUpscalesPerRun: [0, 0], dailyUpscaleCap: [0, 0], limitPauseHours: [1, 24], delayMs: [0, 400], autoMinutes: [0, 0], runOnLoadHours: [0, 0] };

    function readForm() {
      for (const [key, id] of Object.entries(FIELDS)) {
        const el = $(id);
        if (el.type === 'checkbox') settings[key] = el.checked;
        else if (NUMERIC[key]) { const [min, dflt] = NUMERIC[key]; const v = parseInt(el.value, 10); settings[key] = isNaN(v) ? dflt : Math.max(min, v); }
        else settings[key] = el.value;
      }
      settings.scope = $('scopeSelected').checked ? 'selected' : 'current';
      if (settings.upscalePauseMaxSec < settings.upscalePauseMinSec) settings.upscalePauseMaxSec = settings.upscalePauseMinSec;
      settings.selectedProjects = Array.from(root.querySelectorAll('.projects input:checked')).map((i) => i.value);
      settings.quality = $('qUpscaled').checked ? 'upscaled' : 'original';
      settings.videoQuality = $('vqUpscaled').checked ? 'upscaled' : 'original';
      settings.imageUpscale = (settings.imageUpscale || '2K').trim() || '2K';
      settings.videoUpscale = (settings.videoUpscale || '1080p').trim() || '1080p';
      settings.upscaleLabel = settings.upscaleLabel || 'Upscal';
      settings.rpcListing = (settings.rpcListing || 'Zzl0ze').trim();
      settings.rpcMedia = (settings.rpcMedia || 'as29s').trim();
      const m = String(settings.autoProjectId || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      settings.autoProjectId = m ? m[0].toLowerCase() : '';
      saveSettings(settings);
      $('download').textContent = 'Download'; // a scan's count no longer applies
      if (excluded.size) $('download').textContent = `Download (${excluded.size} unticked left out)`;
      if (settings.learnMode) installLearnHooks();
      scheduleAuto();
      renderStatus();
      return settings;
    }
    function writeForm() {
      for (const [key, id] of Object.entries(FIELDS)) {
        const el = $(id);
        if (el.type === 'checkbox') el.checked = !!settings[key];
        else el.value = settings[key] == null ? '' : settings[key];
      }
      ($('scope' + (settings.scope === 'selected' ? 'Selected' : 'Current'))).checked = true;
      ($('q' + (settings.quality === 'upscaled' ? 'Upscaled' : 'Original'))).checked = true;
      ($('vq' + (settings.videoQuality === 'upscaled' ? 'Upscaled' : 'Original'))).checked = true;
      renderProjects(); renderLearned(); renderStatus();
    }
    let locked = false; // settings are locked while a run goes
    function renderProjects() {
      const projects = discoverProjectsFromDom();
      const el = $('projects');
      const list = Object.values(projects).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
      if (!list.length) { setHTML(el, '<span class="muted">No projects discovered yet. Visit the Flow home page, then click "Refresh list".</span>'); return; }
      const sel = new Set((settings.selectedProjects || []).map((s) => s.toLowerCase()));
      setHTML(el, list.map((p) => `<label><input type="checkbox" value="${p.id}" ${sel.has(p.id) ? 'checked' : ''}${locked ? ' disabled' : ''}> <span>${escapeHtml(p.title || '(untitled)')} <span class="muted">${p.id.slice(0, 8)}</span></span></label>`).join(''));
    }
    let creditsText = '';
    function chip(text, kind) {
      const el = document.createElement('span');
      el.className = 'chip' + (kind ? ' ' + kind : '');
      el.textContent = el.title = text;
      return el;
    }
    function renderStatus() {
      const wiz = getWiz();
      const cur = currentProjectId();
      const up = anyUpscale(settings);
      const doneN = Object.keys(loadDone()).length;
      const lastRun = store.get('fbd.lastRun', null);
      const chips = [
        wiz.at ? chip('● Signed in', 'ok') : chip('○ Not signed in (or still loading)', 'warn'),
        cur ? chip(`Project: ${projectTitleFor(cur) || cur.slice(0, 8)}`) : chip('No project open', up ? 'warn' : ''),
        chip(`${doneN.toLocaleString()} in history`),
      ];
      if (up) chips.push(chip(`Upscales 24 h: ${upscalesLast24h()}${settings.dailyUpscaleCap > 0 ? ` / ${settings.dailyUpscaleCap}` : ''}`));
      if (creditsText) chips.push(chip(creditsText));
      if (lastRun) chips.push(chip(`Last run ${fmtHuman(lastRun)}`));
      $('status').replaceChildren(...chips);
      const limitAt = store.get('fbd.upscaleLimitAt', 0);
      const pauseMs = Math.max(1, settings.limitPauseHours || 24) * 3600000;
      const warn = $('statusWarn');
      warn.hidden = !(limitAt && Date.now() - limitAt < pauseMs);
      if (!warn.hidden) warn.textContent = `⏸ Flow's upscale limit was recorded ${fmtHuman(limitAt)}. Upscaling is paused until ${fmtHuman(limitAt + pauseMs)}, unless the first upscale of your next Download works.`;
      renderSummaries();
    }
    function renderSummaries() {
      const spots = loadSpots(), ids = targetProjectIds(settings);
      $('spotLine').textContent = ids.slice(0, 5).map((id) => `Last saved in ${projectTitleFor(id) || id.slice(0, 8)}: ${describeSpots(spots[id], settings) || 'nothing yet (Scan looks it up from past runs)'}`).join('\n');
      $('spotLine').hidden = !ids.length;
      $('qUpLabel').textContent = `Upscaled ${settings.imageUpscale || '2K'}`;
      $('vqUpLabel').textContent = `Upscaled ${settings.videoUpscale || '1080p'}`;
      $('qPicRow').hidden = !settings.images;
      $('qVidRow').hidden = !settings.videos;
      const secs = (key, dflt) => Math.round((store.get(key, 0) || dflt) / 1000 + upscalePauseRange(settings).reduce((a, b) => a + b) / 2);
      const upPics = settings.images && settings.quality === 'upscaled', upVids = settings.videos && settings.videoQuality === 'upscaled';
      const each = [upPics && `about ${secs(AVG_UP_KEY, 12000)} s per picture`, upVids && `about ${secs(AVG_UP_VIDEO_KEY, 45000)} s per video`].filter(Boolean).join(', ');
      $('qualityHint').textContent = upPics || upVids
        ? `Flow upscales each ${upPics && upVids ? 'picture and video' : upPics ? 'picture' : 'video'} one at a time (${each}). Keep this project open and the tab visible; the run pauses while the tab is hidden.`
        : 'Saves the files Flow already stores, straight away.';
      const f = [];
      if (settings.favoritesOnly) f.push('favorites only');
      if (settings.includeUndated) f.push('undated included');
      if (settings.keywordInclude) f.push(`prompt has "${settings.keywordInclude}"`);
      if (settings.keywordExclude) f.push(`not "${settings.keywordExclude}"`);
      if (settings.modelFilter) f.push(`model "${settings.modelFilter}"`);
      if (settings.excludeUploads) f.push('no uploads');
      if (settings.includeEditVersions) f.push('earlier edit versions');
      if (settings.includeReferences) f.push('reference images');
      if (settings.includeTrash) f.push('Trash included');
      $('sumFilters').textContent = f.join(' · ') || 'none';
      $('sumUpscale').textContent = `${settings.imageUpscale || '2K'} pictures, ${settings.videoUpscale || '1080p'} videos, ${upscalePauseText(settings)} apart` +
        (settings.maxUpscalesPerRun > 0 ? `, ${settings.maxUpscalesPerRun} per run` : '') + (settings.dailyUpscaleCap > 0 ? `, ${settings.dailyUpscaleCap} per day`
          : (() => { const fl = knownFlowLimit(settings); return fl ? `, Flow's limit ≈${fl.count} a day` : ''; })());
      $('sumProjects').textContent = settings.scope === 'selected' ? `${(settings.selectedProjects || []).length} selected` : 'this project only';
      const tmMode = typeof GM_info !== 'undefined' && GM_info && GM_info.downloadMode;
      $('sumSaving').textContent = settings.downloadMode === 'tampermonkey' ? `Downloads/${settings.subfolder || ''}${settings.folderBySize ? '/size' : ''}${settings.folderByProject ? '/project' : ''}${settings.folderByMonth ? '/month' : ''}` +
        (tampermonkeyIssue(settings, typeof GM_info !== 'undefined' ? GM_info : null) ? ` · ⚠ Tampermonkey's Download Mode is ${tmMode}, not Browser API` : '') : 'Downloads folder, no subfolders';
      const a = [];
      if (settings.autoMinutes > 0) a.push(`every ${settings.autoMinutes} min`);
      if (settings.runOnLoadHours > 0) a.push(`on load after ${settings.runOnLoadHours} h`);
      $('sumAuto').textContent = a.join(' · ') || 'off';
      $('sumPanel').textContent = settings.showFab === false ? 'button hidden · Alt+Shift+F' : 'button shown · Alt+Shift+F';
    }
    function renderLearned() {
      const l = loadLearned();
      const keys = Object.keys(l).filter((k) => k !== 'at');
      $('learnedBox').textContent = keys.length ? keys.map((k) => `${k}: ${Array.isArray(l[k]) ? l[k].join(', ') : l[k]}`).join('\n') + (l.at ? `\n(observed ${fmtHuman(l.at)})` : '') : (settings.learnMode ? 'Learning… open a project, hover a picture, open its menu and download it once by hand, then click "Refresh learned".' : 'Nothing learned yet. Turn on "Learn from my clicks" first.');
    }
    // Items unticked in the list after a Scan; the next Download or Test leaves them out.
    // They are not marked as done, so they show up again in the next scan.
    const excluded = new Set();
    let listed = [];
    const PICK_MAX = 5000;
    function renderItems(items, pickable) {
      const el = $('items');
      listed = items;
      el.classList.toggle('picking', !!pickable);
      if (!items.length) { $('itemsHead').textContent = 'Matching items (0)'; setHTML(el, '<span class="muted">No matching items.</span>'); return; }
      const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
      const kids = [];
      if (pickable) {
        const bar = mk('div', 'pickBar');
        for (const [id, t, tip] of [['pickAll', 'Tick all'], ['pickNone', 'Untick all'],
          ['markPicked', 'Mark ticked as done', 'Add the ticked ones to the download history without downloading them; runs then skip them'],
          ['unmarkPicked', 'Mark ticked as not done', 'Take the ticked ones out of the download history at the chosen quality, so runs offer them again']]) {
          const b = mk('button', 'link', t); b.id = id; b.type = 'button'; if (tip) b.title = tip; bar.append(b);
        }
        bar.append(mk('span', 'muted', 'Untick what you don\'t want; Shift-click ticks or unticks a range.'));
        kids.push(bar);
      }
      const done = loadDone();
      const TAGS = { saved: '✔ saved', marked: '✔ marked done', original: 'original saved, not upscaled yet' };
      items.slice(0, PICK_MAX).forEach((i, n) => {
        const row = mk(pickable ? 'label' : 'div', 'pick');
        if (pickable) {
          const cb = mk('input'); cb.type = 'checkbox'; cb.dataset.n = n; cb.checked = !excluded.has(i.mediaId); cb.disabled = locked;
          row.classList.toggle('off', !cb.checked);
          row.append(cb);
        }
        const src = thumbUrl(i);
        if (src) { const img = mk('img'); img.loading = 'lazy'; img.alt = ''; img.onerror = () => img.replaceWith(mk('span', 'noimg')); img.src = src; row.append(img); } else row.append(mk('span', 'noimg'));
        const txt = mk('span', '', `${fmtHuman(i.createdMs)} · ${i.kind}${i.model ? ' · ' + i.model : ''} · ${i.title || '(untitled)'} `);
        txt.append(mk('span', 'muted', `${i.mediaId.slice(0, 8)}${i.createdSource === 'guess' ? ' · date≈' : ''}${i.trashed || i.hidden === 'other' ? ' · in the Trash' : i.hidden === 'edit' ? ' · earlier version' : i.hidden === 'reference' ? ' · reference' : i.inGrid === false ? ' · not in the grid' : ''}`));
        const st = markState(i, settings, done);
        if (st) txt.append(mk('span', st === 'original' ? 'muted' : 'tag', ` · ${TAGS[st]}`));
        row.append(txt);
        kids.push(row);
      });
      if (items.length > PICK_MAX) kids.push(mk('div', 'muted', `…and ${items.length - PICK_MAX} more${pickable ? ' (always included)' : ''}`));
      const top = el.scrollTop;
      el.replaceChildren(...kids);
      el.scrollTop = top;
      renderPickCount(pickable);
    }
    function markPicked(asDone) {
      const picked = listed.slice(0, PICK_MAX).filter((i) => !excluded.has(i.mediaId));
      if (!picked.length) { log('Nothing is ticked.'); return; }
      const done = loadDone();
      const states = picked.map((i) => markState(i, settings, done));
      const q = qualityText(settings);
      if (asDone) {
        const n = states.filter((s) => s !== 'saved' && s !== 'marked').length;
        if (!n) { log(`All ${picked.length} ticked item(s) are already in the history at ${q}.`); return; }
        if (!confirm(`Mark ${n} ticked item(s) as already downloaded at ${q}? Nothing is downloaded; runs will skip them.`)) return;
        log(`Marked ${markItemsDone(picked, settings)} ticked item(s) as done at ${q}.`);
      } else {
        const saved = states.filter((s) => s === 'saved').length, marked = states.filter((s) => s === 'marked').length;
        if (!saved && !marked) { log(`None of the ${picked.length} ticked item(s) are in the history at ${q}.`); return; }
        if (!confirm(`Mark ${saved + marked} ticked item(s) as not done at ${q}?${saved ? `\n${saved} of them were really saved by the script; they will be offered (and downloaded) again.` : ''} Files on disk are not touched.`)) return;
        log(`Marked ${markItemsNotDone(picked, settings)} ticked item(s) as not done at ${q}; runs will offer them again.`);
      }
      renderItems(listed, true);
      renderStatus();
    }
    function renderPickCount(pickable) {
      const n = listed.length, on = n - listed.filter((i) => excluded.has(i.mediaId)).length;
      $('itemsHead').textContent = pickable && on < n ? `Matching items (${on} of ${n} ticked)` : `Matching items (${n})`;
      if (pickable) $('download').textContent = on ? `Download ${on}` : 'Download';
    }
    let lastPick = -1;
    $('items').addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (b && (b.id === 'markPicked' || b.id === 'unmarkPicked')) {
        if (running) { log('Wait for the run to finish (or Stop it) before changing marks.'); return; }
        markPicked(b.id === 'markPicked');
        return;
      }
      if (b && (b.id === 'pickAll' || b.id === 'pickNone')) {
        const on = b.id === 'pickAll';
        for (const i of listed) { if (on) excluded.delete(i.mediaId); else excluded.add(i.mediaId); }
        for (const cb of $('items').querySelectorAll('input[type=checkbox]')) { cb.checked = on; cb.closest('.pick').classList.toggle('off', !on); }
        renderPickCount(true);
        return;
      }
      const cb = ev.target.closest('input[type=checkbox]');
      if (!cb) return;
      const n = +cb.dataset.n, on = cb.checked;
      const from = ev.shiftKey && lastPick >= 0 ? Math.min(lastPick, n) : n, to = ev.shiftKey && lastPick >= 0 ? Math.max(lastPick, n) : n;
      const boxes = $('items').querySelectorAll('input[type=checkbox]');
      for (let k = from; k <= to; k++) {
        const it = listed[k], box = boxes[k];
        if (!it || !box) continue;
        box.checked = on; box.closest('.pick').classList.toggle('off', !on);
        if (on) excluded.delete(it.mediaId); else excluded.add(it.mediaId);
      }
      lastPick = n;
      renderPickCount(true);
    });
    let prog = null, act = null, actTimer = null, runStartAt = 0;
    function setLines(el, lines) {
      el.replaceChildren(...lines.map(([cls, text, extra]) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; if (extra) d.append(extra); return d; }));
    }
    // The deferred items of the current (or last) run, and the box that lists them.
    let deferList = [], deferShown = -1;
    function defLink(n, text) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'link defLink'; b.title = 'See which ones were deferred and why';
      b.textContent = text || `⏭ ${n} deferred`;
      return b;
    }
    function renderDeferred() {
      const box = $('deferBox'), el = $('deferItems');
      box.hidden = !deferList.length;
      $('deferHead').textContent = `Deferred (${deferList.length})`;
      if (!deferList.length) { el.replaceChildren(); deferShown = 0; return; }
      if (!box.open || deferShown === deferList.length) return; // rows are built when the box is open
      deferShown = deferList.length;
      const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
      const why = mk('div', 'reasons');
      for (const g of groupDeferred(deferList)) why.append(mk('div', '', `${g.n} × ${g.reason}`));
      const kids = [why];
      for (const { it, reason } of deferList.slice(0, PICK_MAX)) {
        const row = mk('div', 'pick');
        const src = thumbUrl(it);
        if (src) { const img = mk('img'); img.loading = 'lazy'; img.alt = ''; img.onerror = () => img.replaceWith(mk('span', 'noimg')); img.src = src; row.append(img); } else row.append(mk('span', 'noimg'));
        const txt = mk('span', '', `${fmtHuman(it.createdMs)} · ${it.kind} · ${it.title || '(untitled)'} `);
        txt.append(mk('span', 'muted', it.mediaId.slice(0, 8)), mk('span', 'why', reason));
        row.append(txt);
        kids.push(row);
      }
      if (deferList.length > PICK_MAX) kids.push(mk('div', 'muted', `…and ${deferList.length - PICK_MAX} more`));
      el.replaceChildren(...kids);
    }
    function setDeferred(list) { deferList = list; deferShown = -1; $('deferBox').open = false; renderDeferred(); }
    $('deferBox').addEventListener('toggle', renderDeferred);
    function showDeferred() {
      if (view !== 'open') setView('open');
      showTab('main');
      $('deferBox').open = true; renderDeferred();
      try { $('deferBox').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) { /* ignore */ }
    }
    for (const id of ['progress', 'mLines']) $(id).addEventListener('click', (ev) => { if (ev.target.closest('.defLink')) showDeferred(); });
    let runBar = null, folderBar = null;
    function setBars(run, folder) {
      runBar = run; folderBar = folder;
      const draw = (bar, fills, pPct, mPct, rows, nameEl) => {
        const on = !!bar && !bar.hidden, pct = on ? `${barPct(bar.frac)}%` : '';
        for (const id of rows) $(id).hidden = !on;
        for (const id of fills) $(id).style.width = pct || '0%';
        $(mPct).textContent = pct;
        $(pPct).textContent = on ? [bar.nums, pct].filter(Boolean).join(' · ') : '';
        $(nameEl).textContent = on ? bar.name : '';
      };
      draw(run, ['barfill', 'mBar'], 'pPct', 'mPct', ['pRunRow', 'mRunRow'], 'pRunName');
      draw(folder, ['pFolderFill', 'mFolderFill'], 'pFolderPct', 'mFolderPct', ['pFolderRow', 'mFolderRow'], 'pFolderName');
    }
    function renderProgress() {
      const full = [], mini = [];
      if (prog && prog.item) {
        const what = `${prog.item.kind === 'video' ? 'Video' : 'Picture'} · ${prog.item.title || prog.item.mediaId.slice(0, 8)}`;
        full.push(['item', what]); mini.push(['item', what]);
      } else if (prog && prog.text) {
        full.push(['msg', prog.text]); mini.push(['msg', prog.text.split('\n')[0]]);
      } else {
        full.push(['msg', 'Ready. Scan lists what would be downloaded without saving anything; Download starts saving.']);
      }
      if (act) {
        const now = Date.now();
        const t = act.until ? ` ${Math.max(0, Math.ceil((act.until - now) / 1000))} s left` : (now - act.at >= 2000 ? ` ${Math.floor((now - act.at) / 1000)} s` : '');
        full.push(['step', `→ ${act.text}${t}`]); mini.push(['step', `→ ${act.text}${t}`]);
      }
      let eta = '', each = '';
      if (prog && prog.item && prog.n - prog.i > 1) {
        const since = Date.now() - prog.at, L = prog.left, p = L && L.plan;
        const leftMs = L ? L.ms - since : prog.perMs * (prog.n - prog.i) - since;
        const d = fmtDuration(leftMs), about = d === 'under a minute' ? 'less than a minute' : 'about ' + d;
        const clock = (ms) => fmtHuman(ms).slice(new Date(ms).toDateString() === new Date().toDateString() ? 11 : 0);
        if (p && p.stopped) {
          eta = `The upscale limit ends this run in ${about}`;
          each = ` (around ${clock(Date.now() + leftMs)}; all ${p.wanted.toLocaleString('en-US')} left would take ≈${fmtDuration(L.fullMs - since)} with no limit)`;
        } else {
          eta = `${about[0].toUpperCase()}${about.slice(1)} left`;
          each = p && p.blocked === 'day' ? ` (upscaling stops at the daily limit around ${clock(Date.now() + (p.blockedAt - L.lim.now) * L.k - since)}; the rest are saved at original)`
            : ` (≈${Math.round(prog.perMs / 1000)} s each)`;
        }
      }
      const c = prog && prog.counts;
      if (prog && prog.text) {
        // after a run: the message already has the counts, so only the way to the list
        if (c && c.deferred) { const t = `⏭ See the ${c.deferred} deferred and why`; full.push(['eta', '', defLink(0, t)]); mini.push(['eta', '', defLink(0, t)]); }
      } else {
        const tally = c && (c.ok || c.fail) ? `✔ ${c.ok} saved${c.fail ? ` · ✘ ${c.fail} failed` : ''}` : '';
        if (eta || tally || (c && c.deferred)) {
          const line = (head) => [head, tally].filter(Boolean).join(' · ') + (c && c.deferred && (head || tally) ? ' · ' : '');
          full.push(['eta', line(eta && eta + each), c && c.deferred ? defLink(c.deferred) : null]);
          mini.push(['eta', line(eta), c && c.deferred ? defLink(c.deferred) : null]);
        }
      }
      renderDeferred();
      setLines($('progress'), full); setLines($('mLines'), mini);
      $('card').classList.toggle('idle', !runBar && !folderBar); // no bars for idle or scan text
      const lead = runBar && !runBar.hidden ? runBar : folderBar; // the small card's title carries the top bar's count
      $('mCount').textContent = prog && prog.item && lead ? lead.nums : '';
    }
    activity = (text, opts) => {
      act = text ? { text, at: Date.now(), until: opts && opts.untilMs ? Date.now() + opts.untilMs : 0 } : null;
      if (act && !actTimer) actTimer = setInterval(renderProgress, 1000);
      if (!act && actTimer) { clearInterval(actTimer); actTimer = null; }
      renderProgress();
    };
    function progress(i, n, item, counts, ctx) {
      if (i === 0 || !runStartAt) runStartAt = Date.now();
      const perMs = i > 0 ? (Date.now() - runStartAt) / i : estimateRunMs([item], settings, store.get(AVG_UP_KEY, 0), store.get(AVG_UP_VIDEO_KEY, 0));
      let left = null;
      if (item && ctx && ctx.keep) {
        // plan the rest against the upscale limits, scaled by how fast this run has really gone
        const { lim, plan } = planFor(ctx.keep.slice(i), settings, ctx.runUps);
        const planned = i > 0 ? estimateRunMs(ctx.keep.slice(0, i), settings, store.get(AVG_UP_KEY, 0), store.get(AVG_UP_VIDEO_KEY, 0)) : 0;
        const k = planned > 0 ? Math.min(4, Math.max(0.25, (Date.now() - runStartAt) / planned)) : 1;
        left = { plan, lim, k, ms: plan.ms * k, fullMs: plan.fullMs * k };
      }
      prog = item ? { i, n, item, perMs, at: Date.now(), counts, left } : null;
      if (left) {
        const next = runBarInfo(i, n, { plan: left.plan, runUps: ctx.runUps, probing: ctx.probing, coversFolder: ctx.coversFolder, limitUnknown: !left.lim.perDay });
        // the estimate shifts a little as the run goes; the bar shouldn't slide back because of it
        if (runBar && runBar.unit === next.unit) next.frac = Math.max(runBar.frac, next.frac);
        setBars(next, folderBarInfo(ctx.folder));
      }
      renderProgress();
    }
    function finish(text, counts, end) {
      if (end) setBars(finalRunBar(runBar, end.upscales, end.handled, end.n, end.reachedEnd), folderBarInfo(end.folder));
      prog = { text, counts }; runStartAt = 0;
      const m = /(\d+) saved, (\d+) failed/.exec(text);
      $('fabBadge').textContent = m ? `✔ ${m[1]}${m[2] !== '0' ? ` ✘ ${m[2]}` : ''}` : '!';
      $('fab').title = text;
      activity(null);
    }

    // Views: the round button, the full panel, or (during a run) a short card that sits
    // below Chrome's download pop-up, which covers the top-right of the page.
    const POS_KEY = 'fbd.uiPos';
    let view = 'closed', viewBeforeRun = 'open', compactRun = false;
    let pos = store.get(POS_KEY, null) || { right: 16, bottom: 16 };
    function fitToViewport(dragging) {
      const w = host.offsetWidth || 160, h = host.offsetHeight || 48;
      // Only a drag changes the saved spot; a wider view (the panel opened from a button dragged
      // to the left edge) is shifted to fit without moving the button.
      if (dragging) {
        pos.right = Math.max(0, Math.min(pos.right, innerWidth - w));
        pos.bottom = Math.max(0, Math.min(pos.bottom, innerHeight - h));
      }
      host.style.right = `${Math.max(0, Math.min(pos.right, innerWidth - w))}px`;
      host.style.bottom = `${Math.max(0, Math.min(pos.bottom, innerHeight - h - 8))}px`;
    }
    function setView(v) {
      view = v;
      panel.classList.toggle('on', v === 'open');
      $('mini').classList.toggle('on', v === 'mini');
      $('fab').classList.toggle('on', v === 'closed' && settings.showFab !== false);
      if (v === 'open') { $('fabBadge').hidden = true; renderProjects(); renderLearned(); renderStatus(); }
      fitToViewport();
    }
    /** isButton: the handle is itself a button (the round one), so a press that moves a few
     *  pixels is a drag and the click that follows it is ignored. */
    let dragEndedAt = 0;
    function makeDraggable(handle, isButton) {
      handle.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || (!isButton && ev.target.closest('button'))) return;
        const r0 = host.getBoundingClientRect();
        const sx = ev.clientX, sy = ev.clientY, right0 = innerWidth - r0.right, bottom0 = innerHeight - r0.bottom;
        let moved = false;
        handle.setPointerCapture(ev.pointerId);
        const move = (e) => {
          if (!moved && Math.hypot(e.clientX - sx, e.clientY - sy) < 5) return;
          moved = true;
          pos = { right: right0 - (e.clientX - sx), bottom: bottom0 - (e.clientY - sy) }; fitToViewport(true);
        };
        const up = () => {
          handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
          if (moved) { store.set(POS_KEY, pos); dragEndedAt = Date.now(); }
        };
        handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
      });
      if (isButton) return; // a double-click on the round button would open the panel twice
      handle.addEventListener('dblclick', (ev) => {
        if (ev.target.closest('button')) return;
        pos = { right: 16, bottom: 16 }; store.set(POS_KEY, pos); fitToViewport();
      });
    }
    makeDraggable($('dragPanel')); makeDraggable($('dragMini')); makeDraggable($('fab'), true);
    window.addEventListener('resize', () => fitToViewport());

    function showTab(name) {
      if (!root.querySelector(`.pane[data-pane="${name}"]`)) name = 'main';
      for (const t of root.querySelectorAll('.tab')) t.classList.toggle('on', t.dataset.tab === name);
      for (const p of root.querySelectorAll('.pane')) p.classList.toggle('on', p.dataset.pane === name);
      store.set('fbd.tab', name);
    }
    for (const t of root.querySelectorAll('.tab')) t.addEventListener('click', () => showTab(t.dataset.tab));
    showTab(store.get('fbd.tab', 'main'));
    renderProgress();

    /** compact: shrink to the run card while this run goes (downloads, not scans). */
    function setRunning(on, compact) {
      for (const id of ['scan', 'download', 'test1', 'markDone', 'unmarkDone']) $(id).disabled = on;
      // Lock the settings too: the run uses what was set when it started, and buttons such as
      // Backup save the form, so a change made mid-run could apply partway through.
      locked = on;
      for (const el of root.querySelectorAll('.pane input, .pane select, .pane textarea')) el.disabled = on;
      for (const id of ['refreshProjects', 'resetLimit', 'refreshLearned', 'applyLearned', 'restore', 'clear']) $(id).disabled = on;
      $('lockNote').hidden = !on;
      $('stop').disabled = $('mStop').disabled = !on;
      $('stop').hidden = !on; $('download').hidden = on;
      if (on) { prog = { text: 'Starting…' }; setBars({ unit: 'start', name: 'This run', frac: 0, nums: '' }, null); renderProgress(); }
      if (on && compact) {
        compactRun = true; viewBeforeRun = view;
        showTab('main'); setView('mini');
      } else if (!on && compactRun) {
        compactRun = false;
        if (view === 'mini') setView(viewBeforeRun === 'closed' ? 'closed' : 'open');
        if (view === 'closed') $('fabBadge').hidden = false;
      }
      $('minimize').hidden = !(on && compactRun);
      renderStatus();
    }
    const ui = { log, renderItems, progress, setRunning, finish, setDeferred };
    function requestStop() { stopFlag = true; log('Stopping after the current file…'); activity('Stopping after the current file…'); }

    $('fab').addEventListener('click', () => {
      if (Date.now() - dragEndedAt < 400) return; // the end of a drag, not a click
      setView(running && compactRun ? 'mini' : 'open');
    });
    $('close').addEventListener('click', () => setView(running && compactRun ? 'mini' : 'closed'));
    $('minimize').addEventListener('click', () => setView('mini'));
    $('showFab').addEventListener('change', () => setView(view));
    function togglePanel() { setView(view === 'open' ? (running && compactRun ? 'mini' : 'closed') : 'open'); }
    document.addEventListener('keydown', (e) => {
      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyF') { e.preventDefault(); e.stopPropagation(); togglePanel(); }
    }, true);
    try { if (typeof GM_registerMenuCommand === 'function') GM_registerMenuCommand('Open Flow Export', () => setView('open')); } catch (e) { /* ignore */ }
    $('expand').addEventListener('click', () => setView('open'));
    $('mStop').addEventListener('click', requestStop);
    $('popupTip').hidden = !!store.get('fbd.hidePopupTip', false);
    $('tipHide').addEventListener('click', () => { store.set('fbd.hidePopupTip', true); $('popupTip').hidden = true; });
    $('copyLog').addEventListener('click', (ev) => {
      ev.preventDefault(); // the button sits in the log's summary; do not fold it
      const btn = ev.currentTarget;
      const done = (t) => { btn.textContent = t; setTimeout(() => { btn.textContent = 'Copy'; }, 1500); };
      try { navigator.clipboard.writeText(logEl.textContent).then(() => done('Copied'), () => done('Copy failed')); } catch (e) { done('Copy failed'); }
    });
    $('refreshProjects').addEventListener('click', () => { readForm(); renderProjects(); log('Project list refreshed from this page.'); });
    for (const id of Object.values(FIELDS).concat(['scopeCurrent', 'scopeSelected', 'qOriginal', 'qUpscaled', 'vqOriginal', 'vqUpscaled'])) $(id).addEventListener('change', readForm);
    $('projects').addEventListener('change', readForm);

    $('scan').addEventListener('click', async () => {
      if (running) return;
      readForm(); running = true; stopFlag = false; setRunning(true);
      try {
        const s = await scan(settings, log);
        const f = filterItems(s.items, settings);
        log(`Would download ${f.keep.length} item(s). Skipped: ${skipSummary(f)}.`);
        let est = '';
        if (f.keep.length) { const { lim, plan } = planFor(f.keep, settings); const t = describePlan(plan, settings, lim); est = '\n' + t; log(t); }
        setBars(null, null);
        finish(`Scan done, nothing downloaded:\n${describeMatches(f.keep, settings)}.${est}\n${skipSummaryShort(f).replace(/^s/, 'S')}.${f.keep.length ? '\n↓ The matching items are listed below.' : ''}${f.skippedBehind && settings.skipDone ? '\nUntick Start from last saved to get the older ones.' : ''}${f.skippedMarked && !f.keep.length ? '\nHand marks hold pictures back: Tools → Undo marks in range takes them away.' : ''}${settings.favoritesOnly && s.items.length && !s.items.some((i) => i.favorite) ? '\nNothing here is hearted in Flow yet. Heart the ones you want in the grid, or untick Favorites only (Options → Filters).' : ''}`);
        excluded.clear(); lastPick = -1;
        renderItems(f.keep, true);
        $('itemsBox').open = f.keep.length > 0;
        try { $('itemsBox').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) { /* ignore */ }
      } catch (e) { log(`Error: ${e.message}`); finish(`Error: ${e.message}`); }
      finally { running = false; setRunning(false); }
    });
    // A run lists what it works on (without checkboxes), so the picks apply to this one run.
    const takePicks = () => { const ex = new Set(excluded); excluded.clear(); return ex; };
    $('download').addEventListener('click', () => { readForm(); const exclude = takePicks(); setRunning(true, true); runDownload(settings, ui, { exclude }); });
    $('test1').addEventListener('click', () => { readForm(); const exclude = takePicks(); setRunning(true, true); runDownload(settings, ui, { limit: 1, exclude }); });
    $('stop').addEventListener('click', requestStop);
    $('resetLimit').addEventListener('click', () => { store.set('fbd.upscaleLimitAt', 0); renderStatus(); log('Upscale limit pause reset.'); });
    $('refreshLearned').addEventListener('click', () => { if (!settings.learnMode) { log('Turn on "Learn from my clicks" first.'); return; } learnedNow(); renderLearned(); log('Learned values refreshed from what the page did since Learn mode was enabled.'); });
    $('applyLearned').addEventListener('click', () => {
      const l = loadLearned();
      const map = { rpcListing: 'rpcListing', rpcMedia: 'rpcMedia', rpcCredits: 'rpcCredits', downloadLabel: 'downloadLabel', upscaleLabel: 'upscaleLabel', imageUpscale: 'imageUpscale', optionsLabel: 'optionsLabel' };
      let n = 0;
      for (const [k, sk] of Object.entries(map)) if (l[k]) { settings[sk] = String(l[k]); n++; }
      if (Array.isArray(l.rpcUpscaleIds) && l.rpcUpscaleIds.length) { settings.rpcUpscaleIds = uniq(String(settings.rpcUpscaleIds || '').split(',').map((s) => s.trim()).filter(Boolean).concat(l.rpcUpscaleIds)).join(','); n++; }
      if (l.optionsLabel) settings.optionsLabel = escapeRe(l.optionsLabel);
      saveSettings(settings); writeForm();
      log(n ? `Applied ${n} learned value(s) to Advanced. Run "Test 1 picture" to verify.` : 'Nothing learned to apply yet.');
    });
    $('credits').addEventListener('click', async () => {
      readForm();
      try { const c = await fetchCredits(settings); creditsText = c.credits != null ? `credits: ${c.credits}${c.tier ? ' (' + c.tier + ')' : ''}` : 'credits: n/a'; renderStatus(); log(c.credits != null ? `Flow credits: ${c.credits}${c.tier ? ' · plan: ' + c.tier : ''}` : `Credits call answered, but the shape was unexpected: ${JSON.stringify(c.raw).slice(0, 200)}`); }
      catch (e) { log(`Credits lookup failed: ${e.message}`); }
    });
    $('diag').addEventListener('click', () => {
      readForm();
      saveViaAnchor(new Blob([JSON.stringify(buildDiagnostics(settings), null, 2)], { type: 'application/json' }), `flow-bulk-diagnose-${fmtStamp(Date.now())}.json`);
      log('Diagnostics JSON saved (signed URLs and tokens are redacted). Scan first to include response samples.');
    });
    // The stored manifest keeps no prompts; the exports fill them in from the last Scan in this tab.
    const manifestForExport = () => withPrompts(loadManifest(), lastScan && lastScan.items);
    const promptNote = () => (lastScan ? '' : ' Scan first to fill in the prompts.');
    $('exportCsv').addEventListener('click', () => { const m = manifestForExport(); if (!m.length) { log('Manifest is empty.'); return; } saveViaAnchor(new Blob([toCsv(m, MANIFEST_COLUMNS)], { type: 'text/csv;charset=utf-8' }), `flow-manifest-full-${fmtStamp(Date.now())}.csv`); log(`Exported ${m.length} manifest row(s) as CSV.${promptNote()}`); });
    $('exportJson').addEventListener('click', () => { const m = manifestForExport(); if (!m.length) { log('Manifest is empty.'); return; } saveViaAnchor(new Blob([JSON.stringify(m, null, 2)], { type: 'application/json' }), `flow-manifest-full-${fmtStamp(Date.now())}.json`); log(`Exported ${m.length} manifest row(s) as JSON.${promptNote()}`); });
    $('backup').addEventListener('click', () => { readForm(); saveViaAnchor(new Blob([JSON.stringify(buildBackup(settings), null, 2)], { type: 'application/json' }), `flow-bulk-backup-${fmtStamp(Date.now())}.json`); log('Backup saved (settings, download history, projects, manifest, learned values).'); });
    $('restore').addEventListener('click', () => $('restoreFile').click());
    $('restoreFile').addEventListener('change', async (ev) => {
      const file = ev.target.files && ev.target.files[0]; ev.target.value = '';
      if (!file) return;
      try {
        const b = JSON.parse(await file.text());
        const n = b.done ? Object.keys(b.done).length : 0;
        if (!confirm(`Import backup from ${b.exportedAt || 'unknown date'}?\nSettings will be replaced; ${n} history entries and ${Array.isArray(b.manifest) ? b.manifest.length : 0} manifest rows will be merged.`)) return;
        restoreBackup(b); settings = loadSettings(); writeForm(); log('Backup imported.');
      } catch (e) { log(`Import failed: ${e.message}`); }
    });
    $('markDone').addEventListener('click', async () => {
      if (running) return;
      readForm();
      if (!confirm(`Mark everything in the selected project(s) ${rangeText(settings)} as already downloaded at ${qualityText(settings)}? Nothing is downloaded; runs will skip these.`)) return;
      running = true; stopFlag = false; setRunning(true);
      try { await markAllDone(settings, log); } catch (e) { log(`Error: ${e.message}`); }
      finally { running = false; setRunning(false); }
    });
    $('unmarkDone').addEventListener('click', async () => {
      if (running) return;
      readForm();
      if (!confirm(`Undo "Mark all current as done" for the selected project(s) ${rangeText(settings)} at ${qualityText(settings)}? Only hand marks are removed; files the script saved stay counted.`)) return;
      running = true; stopFlag = false; setRunning(true);
      try { await unmarkManual(settings, log); } catch (e) { log(`Error: ${e.message}`); }
      finally { running = false; setRunning(false); }
    });
    $('clear').addEventListener('click', () => {
      if (!confirm('Forget the list of already-downloaded files? Files on disk are not touched.')) return;
      saveDone({}); saveSpots({}); renderStatus(); log('Download history cleared.');
    });

    // Auto-check timer
    let autoTimer = null;
    function scheduleAuto() {
      if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
      if (settings.autoMinutes > 0) {
        autoTimer = setInterval(() => {
          if (running) return;
          if (!getWiz().at) { log('Auto-check skipped: no session token (signed out?).'); return; }
          log(`Auto-check (every ${settings.autoMinutes} min)…`);
          setRunning(true, true); runDownload(settings, ui, { auto: true });
        }, settings.autoMinutes * 60000);
      }
    }

    writeForm();
    scheduleAuto();
    if (settings.learnMode) installLearnHooks();
    if (settings.autoMinutes > 0) log(`Auto-check armed: every ${settings.autoMinutes} min while this tab stays open.`);

    // Run on page load (for scheduled, unattended pulls)
    (function maybeRunOnLoad() {
      if (!(settings.runOnLoadHours > 0) || onLabs) return;
      const last = store.get('fbd.lastRun', 0) || 0;
      if (Date.now() - last < settings.runOnLoadHours * 3600000) return;
      const needProject = anyUpscale(settings) && !currentProjectId();
      if (needProject) {
        const target = settings.autoProjectId || (settings.selectedProjects || [])[0];
        const lastNav = store.get('fbd.autoNavAt', 0) || 0;
        if (target && Date.now() - lastNav > 10 * 60000) {
          store.set('fbd.autoNavAt', Date.now());
          log(`Run on load: opening project ${target.slice(0, 8)} for Upscaled mode…`);
          setTimeout(() => { location.assign(`${location.origin}/project/${target}`); }, 1500);
          return;
        }
        log('Run on load: Upscaled mode needs a project page; set an Auto project in Automation.');
        return;
      }
      setView('open');
      log(`Run on load: last run ${last ? fmtHuman(last) : 'never'} — starting in 8 s (press Stop to cancel)…`);
      let cancelled = false;
      const onStop = () => { cancelled = true; log('Run on load cancelled.'); setRunning(false); };
      $('stop').disabled = false; $('stop').hidden = false; $('download').hidden = true; $('stop').addEventListener('click', onStop, { once: true });
      setTimeout(async () => {
        $('stop').removeEventListener('click', onStop);
        if (cancelled || running) return;
        await waitUntil(() => getWiz().at, 20000, 500);
        if (!getWiz().at) { log('Run on load: no session token; skipping.'); setRunning(false); return; }
        setRunning(true, true); runDownload(settings, ui, { auto: true });
      }, 8000);
    })();

    // Keep the project list fresh as the SPA navigates.
    let lastPath = location.pathname;
    setInterval(() => {
      if (location.pathname !== lastPath) { lastPath = location.pathname; discoverProjectsFromDom(); if (view === 'open') { renderProjects(); renderStatus(); } }
    }, 1500);
    setTimeout(discoverProjectsFromDom, 4000);
  }

  // Mount the panel; never fail silently, and re-mount if the page ever removes it.
  let mountErrors = 0;
  function safeMount() {
    if (document.getElementById('fbd-host')) return;
    try { mountUI(); }
    catch (e) {
      mountErrors++;
      const host = document.getElementById('fbd-host'); if (host) host.remove();
      console.error('[Flow Bulk Downloader] could not build its panel:', e);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', safeMount);
  else safeMount();
  setInterval(() => { if (mountErrors < 3) safeMount(); }, 3000);
})();
