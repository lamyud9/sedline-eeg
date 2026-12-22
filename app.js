/* SedLine EEG 뷰어 — 화면과 동작 */
(function () {
  'use strict';
  const VERSION = 'v1.12.1';
  const BIN_SEC = 10, BIN_MS = BIN_SEC * 1000;
  const NF = DSP.GRID.n;
  const ANALYSIS_VER = 'a1';                              // 분석 방법이 바뀌면 올린다(저장해 둔 결과를 다시 계산)
  const SESSION_GAP_MS = 3 * 3600 * 1000;
  const MAX_SESSION_MS = 8 * 24 * 3600 * 1000;            // 한 번에 화면에 올리는 이어진 기록의 한도(‘최근 7일’보다 조금 크게)
  const COLORS = ['#4fc3f7', '#ff8a65', '#81c784', '#f06292', '#ba68c8', '#ffd54f', '#4db6ac', '#a1887f'];
  const LUT = DSP.turboLUT();
  const POW = new Float64Array(256);                      // 저장된 1바이트 dB 값 → 선형 파워
  for (let i = 1; i < 256; i++) POW[i] = Math.pow(10, DSP.byteToDb(i) / 10);
  const $ = id => document.getElementById(id);

  const S = {
    files: [], tl: null, nCh: 0, labels: [], sides: [], sideGuess: false,
    sessions: [], sesIdx: 0, poolNotes: [], origin: '', poolToken: 0, curKey: '', edge: null, newFrom: NaN, newAt: NaN, grab: false, hold: false, pick: false, pickLive: null, rawBusy: false, rawAgain: false, trc: null,
    viewStart: 0, viewSpan: 0, rawT: 0, raw: null, rawToken: 0, loadToken: 0,
    dbLo: -10, dbHi: 30
  };

  /* ---------- 작은 도구 ---------- */
  const p2 = n => String(n).padStart(2, '0');
  function fmtTime(ms, withSec) {
    const d = new Date(ms);
    return p2(d.getHours()) + ':' + p2(d.getMinutes()) + (withSec ? ':' + p2(d.getSeconds()) : '');
  }
  function fmtDate(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
  }
  function fmtDur(sec) {
    const tot = Math.round(sec / 60), h = Math.floor(tot / 60), m = tot % 60;
    return h ? h + '시간 ' + m + '분' : m + '분';
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function fit(cv) {
    const r = cv.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const W = Math.max(1, Math.round(r.width * dpr)), H = Math.max(1, Math.round(r.height * dpr));
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx: ctx, w: r.width, h: r.height, dpr: dpr };
  }
  function sideOf(label) {
    if (/(^|[^A-Z])L\s*\d|FP1|F7|LEFT/i.test(label)) return 'L';
    if (/(^|[^A-Z])R\s*\d|FP2|F8|RIGHT/i.test(label)) return 'R';
    return '';
  }
  function setStatus(html) { $('status').innerHTML = html; }
  function setProgress(f) {
    $('progress').hidden = f === null;
    if (f !== null) $('bar').style.width = Math.round(f * 100) + '%';
  }
  const tick = () => new Promise(r => setTimeout(r, 0));

  /* ---------- 파일 읽기와 분석 ---------- */
  function fileSource(f) {
    return { name: f.name, size: f.size, slice: (a, b) => f.slice(a, b).arrayBuffer() };
  }
  function bufferSource(name, buf) {
    return { name: name, size: buf.byteLength, slice: (a, b) => Promise.resolve(buf.slice(a, b)) };
  }

  function fnv(buf) {
    const u = new Uint8Array(buf);
    let h = 2166136261 >>> 0;
    for (let i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 16777619) >>> 0; }
    return h.toString(36);
  }
  async function readHeader(src) {
    let head = await src.slice(0, Math.min(src.size, 65536)), h;
    try { h = EDF.parseHeader(head, src.size); }
    catch (e) {
      if (!e.needBytes || e.needBytes > src.size) throw e;
      head = await src.slice(0, e.needBytes);
      h = EDF.parseHeader(head, src.size);
    }
    // 머리말 지문: 이름·크기가 같아도 머리말(보정값·기록 수 등)이 다르면 다른 파일로 본다
    h.hid = fnv(head.slice(0, Math.min(head.byteLength, h.headerBytes || 256)));
    return h;
  }

  /* 머리말을 읽고 시간순으로 정리한다 */
  async function prepare(srcs, my) {
    const notes = [];
    let files = [], i = 0;
    for (const src of srcs) {
      try {
        const h = await readHeader(src);
        if (!h.eeg.length || h.nRecords < 1) throw new Error('뇌파 자료가 없습니다');
        files.push({ src: src, h: h, name: src.name });
        for (const w of h.warnings) notes.push(src.name + ': ' + w);
      } catch (e) { notes.push(src.name + ': 열 수 없음 — ' + e.message); }
      if (++i % 8 === 0) {
        setProgress(i / srcs.length);
        await tick();
        if (my !== S.loadToken) return null;
      }
    }
    // 시간순 정렬. 시작 시각을 못 읽은 파일은 앞 파일 뒤에 이어 붙인다
    files.sort((a, b) => (a.h.startMs === null ? Infinity : a.h.startMs) - (b.h.startMs === null ? Infinity : b.h.startMs) ||
      (a.name < b.name ? -1 : 1));
    let prevEnd = new Date(2000, 0, 1).getTime();
    for (const f of files) {
      f.startMs = f.h.startMs === null ? prevEnd : f.h.startMs;
      f.endMs = f.startMs + f.h.durationSec * 1000;
      prevEnd = f.endMs;
    }
    return { files: files, notes: notes };
  }

  /* 기록 사이가 3시간 넘게 비면 다른 기록(다른 환자·다른 날)으로 본다 */
  function splitSessions(files) {
    const out = [];
    let cur = null;
    for (const f of files) {
      if (!cur || f.startMs - cur.endMs > SESSION_GAP_MS) { cur = { files: [], startMs: f.startMs, endMs: f.endMs }; out.push(cur); }
      cur.files.push(f);
      cur.endMs = Math.max(cur.endMs, f.endMs);
    }
    return out;
  }

  function sessionLabel(s) {
    const d0 = new Date(s.startMs), d1 = new Date(s.endMs);
    const md = d => (d.getMonth() + 1) + '/' + d.getDate();
    return md(d0) + ' ' + fmtTime(s.startMs) + ' ~ ' + (md(d0) !== md(d1) ? md(d1) + ' ' : '') + fmtTime(s.endMs) + ' · ' + s.files.length + '개';
  }

  function renderSessions() {
    const sel = $('session');
    sel.innerHTML = S.sessions.map((s, i) => '<option value="' + i + '">' + esc(sessionLabel(s)) + '</option>').join('');
    $('sesrow').hidden = S.sessions.length < 2;
  }

  /* srcs: {name,size,slice}. opt.origin: 'file' | 'folder' | 'lib' | 'demo' | 'test', opt.cache: 저장해 둔 분석 결과 */
  async function openSources(srcs, opt) {
    opt = opt || {};
    const my = ++S.loadToken;
    $('warn').hidden = true;
    setStatus('파일 ' + srcs.length + '개의 머리말을 읽는 중…');
    setProgress(0);
    // 폴더로 열 때는 ‘읽을 범위’(최근 3일 등) 밖의 파일을 읽지 않는다
    const win = opt.origin === 'folder' ? winMs() : Infinity;
    let skipped = 0;
    if (isFinite(win)) {
      // USB에는 없지만(장비가 오래된 파일을 지움) 앱에 저장해 둔 파일도 범위 안이면 함께 연다
      srcs = srcs.concat(await storedExtras(srcs));
      if (my !== S.loadToken) return;
      // 파일 이름(EEG_연월일_시분초)으로 먼저 걸러, 오래된 파일은 머리말도 읽지 않는다(하루 여유)
      const nt = srcs.map(q => nameMs(q.name));
      const latest = nt.reduce((m, t) => (isFinite(t) && t > m ? t : m), -Infinity);
      if (isFinite(latest)) {
        const keep = srcs.filter((q, i) => !(nt[i] < latest - win - DAY_MS));
        skipped += srcs.length - keep.length;
        srcs = keep;
      }
    }
    const p = await prepare(srcs, my);
    if (!p || my !== S.loadToken) return;
    if (isFinite(win) && p.files.length) {
      const endAll = p.files.reduce((m, f) => Math.max(m, f.endMs), 0);
      const keep = p.files.filter(f => f.endMs > endAll - win);
      skipped += p.files.length - keep.length;
      p.files = keep;
    }
    if (opt.origin === 'folder') winInfo(skipped);
    // 이미 앱에 저장해 둔 파일은 USB가 아니라 그 사본에서 읽는다(다시 받지 않는다)
    if (opt.origin === 'file' || opt.origin === 'folder' || opt.origin === 'drive') {
      await useStored(p.files);
      if (my !== S.loadToken) return;
    }
    if (!p.files.length) {
      setProgress(null);
      setStatus('열 수 있는 EDF 파일이 없습니다.');
      showNotes(p.notes);
      return;
    }
    S.sessions = splitSessions(p.files);
    S.poolNotes = p.notes;
    S.origin = opt.origin || 'file';
    const pool = ++S.poolToken;
    renderSessions();
    // 가장 최근 기록부터 보여 준다(앱에 저장해 둔 것을 다시 열 때는 마지막으로 보던 기록)
    let idx = S.sessions.length - 1;
    if (opt.cache && isFinite(opt.cache.sesStart)) {
      const k = S.sessions.findIndex(q => Math.abs(q.startMs - opt.cache.sesStart) < 1000);
      if (k >= 0) idx = k;
    }
    await showSession(idx, opt.cache);
    if (pool === S.poolToken && (S.origin === 'file' || S.origin === 'folder' || S.origin === 'drive')) savePool(p.files, pool);
  }
  function loadSources(srcs) { return openSources(srcs, { origin: 'test' }); }

  const DAY_MS = 86400000;
  function winMs() { const d = Number($('win').value); return d > 0 ? d * DAY_MS : Infinity; }
  function nameMs(name) {
    const m = /(\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.edf$/i.exec(name || '');
    if (!m) return NaN;
    const t = new Date(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
    return isFinite(t) ? t : NaN;
  }
  function winInfo(skipped) {
    const d = Number($('win').value);
    $('wininfo').textContent = skipped > 0 ? '최근 ' + d + '일만 읽었습니다(그보다 앞선 파일 ' + skipped + '개는 읽지 않음). 예전 기록은 범위를 넓히면 다시 읽습니다.' : '';
  }
  function sameBytes(a, b) {
    const x = new Uint8Array(a), y = new Uint8Array(b);
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  }
  /* 앱에 저장해 둔 파일 가운데 이번에 연 목록에 이름이 없는 것 */
  async function storedExtras(srcs) {
    const out = [];
    if (!hasStore()) return out;
    try {
      const lib = await Store.get('lib');
      if (!lib || !lib.names) return out;
      const keys = lib.keys || lib.names, have = new Set(srcs.map(q => q.name));
      for (let i = 0; i < lib.names.length; i++) {
        if (have.has(lib.names[i])) continue;
        const b = await Store.getFile(keys[i]);
        if (!b || !b.slice) continue;
        const q = blobSource(lib.names[i], b);
        q.libKey = keys[i];
        out.push(q);
      }
    } catch (e) { /* 없으면 USB 것만 연다 */ }
    return out;
  }
  /* 앱에 저장해 둔 것과 같은 파일(이름·크기·머리말이 같음)이면 저장해 둔 사본으로 바꾼다 */
  async function useStored(files) {
    if (!hasStore()) return;
    try {
      const lib = await Store.get('lib');
      if (!lib || !lib.names) return;
      const keys = lib.keys || lib.names, map = new Map();
      lib.names.forEach((n, i) => map.set(n, keys[i]));
      for (const f of files) {
        delete f.libKey;
        if (f.src.stored && f.src.libKey !== undefined) { f.libKey = f.src.libKey; continue; }   // 저장해 둔 것을 그대로 연 파일
        const k = map.get(f.name);
        if (k === undefined) continue;
        const b = await Store.getFile(k);
        if (!b || !b.slice || b.size !== f.src.size) continue;
        const n = Math.min(b.size, f.h.headerBytes || 256), z = Math.max(n, b.size - 4096);
        const four = await Promise.all([b.slice(0, n).arrayBuffer(), f.src.slice(0, n), b.slice(z, b.size).arrayBuffer(), f.src.slice(z, b.size)]);
        if (!sameBytes(four[0], four[1]) || !sameBytes(four[2], four[3])) continue;
        f.src = blobSource(f.name, b);
        f.libKey = k;
      }
    } catch (e) { /* 못 찾으면 USB에서 그대로 읽는다 */ }
  }

  function keyOf(files) { return ANALYSIS_VER + '|' + files.map(f => f.name + ':' + f.src.size + '#' + f.h.hid).join('|'); }

  async function showSession(idx, cache, at) {
    const my = ++S.loadToken;
    const ses = S.sessions[idx];
    if (!ses) return;
    $('session').value = String(idx);
    const notes = S.sessions.length > 1 ? [] : S.poolNotes.slice();
    let files = ses.files;
    // 같은 파일을 두 번 고른 경우와 채널 구성이 다른 파일 제외
    const nCh = Math.min(files[0].h.eeg.length, COLORS.length);
    const kept = [];
    for (const f of files) {
      if (f.h.eeg.length !== files[0].h.eeg.length) { notes.push(f.name + ': 채널 수가 달라 제외했습니다'); continue; }
      if (f.h.eeg.some((s, i) => s.label !== files[0].h.eeg[i].label)) { notes.push(f.name + ': 채널 이름·순서가 첫 파일과 달라 제외했습니다'); continue; }
      if (kept.some(k => k.startMs === f.startMs && k.h.nRecords === f.h.nRecords)) { notes.push(f.name + ': 같은 시각의 파일이 이미 있어 제외했습니다'); continue; }
      kept.push(f);
    }
    files = kept;
    const endAll = files.reduce((m, f) => Math.max(m, f.endMs), 0);
    if (endAll - files[0].startMs > MAX_SESSION_MS) {
      const n0 = files.length;
      files = files.filter(f => f.endMs > endAll - MAX_SESSION_MS);
      notes.push('이어진 기록이 ' + (MAX_SESSION_MS / 86400000) + '일을 넘어 마지막 ' + (MAX_SESSION_MS / 86400000) + '일만 열었습니다(앞쪽 파일 ' + (n0 - files.length) + '개 제외).');
    }
    for (let i = 1; i < files.length; i++) {
      if (files[i].startMs < files[i - 1].endMs - 1000) notes.push(files[i].name + ': 앞 파일과 시간이 겹칩니다(뒤 파일로 덮어씀)');
    }
    const key = keyOf(files);
    let tl = null;
    if (cache && cache.key === key && cache.tl && cache.tl.spec && cache.tl.spec.length === nCh) tl = cache.tl;
    else {
      tl = await analyze(files, nCh, my);
      if (!tl || my !== S.loadToken) return;
    }

    // 상태 갱신
    S.files = files; S.tl = tl; S.nCh = nCh; S.sesIdx = idx;      // 분석이 끝난 뒤에야 보는 기록을 바꾼다
    S.labels = files[0].h.eeg.slice(0, nCh).map(s => s.label || '?');
    S.sides = S.labels.map(sideOf);
    S.sideGuess = S.sides.some(s => !s);
    if (S.sideGuess) S.sides = S.labels.map((l, i) => (i % 2 === 0 ? 'L' : 'R'));   // L1,R1,L2,R2 순서로 가정
    S.raw = null;
    updateSeen(files, tl);
    logCoverage(files);
    // 지난번에 연 뒤 새로 들어온 자료가 있으면 그 시작점부터 보여 준다
    S.rawT = isFinite(at) ? Math.max(files[0].startMs, Math.min(at, tl.tEnd - 1000)) : isFinite(S.newFrom) ? newStart() : files[0].startMs;
    S.curKey = key; S.edge = null;
    autoDb();
    applySpan();
    setProgress(null);
    $('main').hidden = false;
    $('gorep').hidden = false;
    summarize(notes);
    drawAll();
    refreshReading();
    showNewInfo();
    setupJump();
    runAuto();
    logAuto();
    loadRaw();
    if (S.origin === 'lib') libInfo('앱에 저장해 둔 기록입니다. 새 기록은 ‘폴더’나 ‘파일’로 여세요.');
    else if (S.origin !== 'file' && S.origin !== 'folder' && S.origin !== 'drive') libInfo('');
    if (S.origin === 'lib' || S.origin === 'file' || S.origin === 'folder' || S.origin === 'drive') rememberView(key, tl, files[0].startMs);
  }

  /* 파일 하나를 10초 칸으로 분석한다. 결과는 그 파일 첫 칸(g0)부터의 배열. 다른 열기가 시작되면 null */
  async function analyzeFile(f, nCh, my, step) {
      const h = f.h, fs = h.fs;
      const nLoc = Math.ceil(h.durationSec / BIN_SEC) + 3;
      const pf = { n: nLoc, spec: [], met: [], cov: new Float32Array(nLoc) };
      for (let c = 0; c < nCh; c++) {
        pf.spec.push(new Uint8Array(nLoc * NF));
        const m = {};
        for (const k of DSP.METRICS) m[k] = new Float32Array(nLoc).fill(NaN);
        pf.met.push(m);
      }
      const binSamples = BIN_SEC * fs;
      const chunkRecs = Math.max(1, Math.round(600 / h.recordDuration));
      // 공통 시간축(10초 칸)에 맞춘다: 파일이 칸 중간에서 시작하면 첫 칸은 부분 구간(lead)
      const g0 = Math.floor(f.startMs / BIN_MS);                            // 이 파일 첫 칸의 절대 번호(10초 격자)
      const fracMs = f.startMs - g0 * BIN_MS;
      const base = 0;
      const lead = fracMs > 0.5 ? (BIN_MS - fracMs) / 1000 * fs : 0;      // 다음 칸 경계까지의 표본 수
      const leadN = Math.round(lead);
      const firstFull = lead > 0 ? base + 1 : base;
      const edge = k => Math.round(lead + k * binSamples);                 // 파일 기준 절대 표본 위치(오차 누적 없음)
      let leadPending = lead > 0;
      let kDone = 0, bufStart = 0;
      let carry = null;                      // 앞 덩어리에서 칸을 못 채우고 남은 표본
      // 분석 결과를 시간축에 쓴다. 같은 칸에 두 구간이 겹치면 더 많이 채워진 쪽(같으면 나중 것)을 남긴다
      const write = (resAll, g0, nCopy) => {
        for (let i = 0; i < nCopy; i++) {
          const g = g0 + i, cov = resAll[0].cov[i];
          if (g < 0 || g >= pf.n || !(cov > 0) || cov < pf.cov[g] - 0.02) continue;
          for (let c = 0; c < nCh; c++) {
            pf.spec[c].set(resAll[c].spec.subarray(i * NF, (i + 1) * NF), g * NF);
            for (const k of DSP.METRICS) pf.met[c][k][g] = resAll[c][k][i];
          }
          pf.cov[g] = cov;
        }
      };
      for (let r0 = 0; r0 < h.nRecords; r0 += chunkRecs) {
        const n = Math.min(chunkRecs, h.nRecords - r0);
        const buf = await f.src.slice(h.headerBytes + r0 * h.recordBytes, h.headerBytes + (r0 + n) * h.recordBytes);
        if (my !== S.loadToken) return null;
        const dig = EDF.decodeRecords(buf, h, n);
        const last = r0 + n >= h.nRecords;
        let data = [];
        for (let c = 0; c < nCh; c++) {
          const p = EDF.toPhysical(dig[c], h.eeg[c]);
          let x = p.x, clip = p.clip;
          if (carry) {
            const cx = new Float32Array(carry[c].x.length + x.length);
            cx.set(carry[c].x); cx.set(x, carry[c].x.length);
            const cc = new Uint8Array(cx.length);
            cc.set(carry[c].clip); cc.set(clip, carry[c].clip.length);
            x = cx; clip = cc;
          }
          data.push({ x: x, clip: clip });
        }
        if (leadPending && (data[0].x.length >= leadN || last)) {
          const m = Math.min(leadN, data[0].x.length);
          write(data.map(d => DSP.analyzeChannel(d.x.subarray(0, m), d.clip.subarray(0, m), fs, BIN_SEC)), base, 1);
          data = data.map(d => ({ x: d.x.subarray(m), clip: d.clip.subarray(m) }));
          bufStart = m;
          leadPending = false;
        }
        if (!leadPending) {
          const len = data[0].x.length;
          const kAvail = Math.max(kDone, Math.floor((bufStart + len - lead) / binSamples + 1e-9));
          const cut = last ? len : Math.max(0, Math.min(len, edge(kAvail) - bufStart));
          if (cut > 0) {
            const resAll = data.map(d => DSP.analyzeChannel(d.x.subarray(0, cut), d.clip.subarray(0, cut), fs, BIN_SEC));
            write(resAll, firstFull + kDone, last ? resAll[0].nBins : Math.min(kAvail - kDone, resAll[0].nBins));
          }
          kDone = kAvail;
          bufStart += cut;
          data = data.map(d => ({ x: d.x.subarray(cut), clip: d.clip.subarray(cut) }));
        }
        carry = data.map(d => ({ x: d.x.slice(), clip: d.clip.slice() }));
        await step(n);
        if (my !== S.loadToken) return null;
      }
      pf.g0 = g0;
      return pf;
  }
  /* 파일별 분석 결과를 앱 안에 둔다. 같은 파일(이름·크기·시작 시각)은 다음에 다시 계산하지 않는다 */
  const anTail = f => f.name + ':' + f.src.size + '@' + f.startMs + '#' + f.h.hid;
  const anKey = (f, nCh) => 'an:' + ANALYSIS_VER + '|' + NF + '|' + nCh + '|' + anTail(f);
  function anValid(pf, f, nCh) {
    return !!pf && pf.g0 === Math.floor(f.startMs / BIN_MS) && pf.n === Math.ceil(f.h.durationSec / BIN_SEC) + 3 && pf.cov && pf.cov.length === pf.n &&
      Array.isArray(pf.spec) && pf.spec.length === nCh && pf.spec.every(a => a && a.length === pf.n * NF) &&
      Array.isArray(pf.met) && pf.met.length === nCh && pf.met.every(m => m && DSP.METRICS.every(k => m[k] && m[k].length === pf.n));
  }

  /* 10초 칸 단위 분석. 다른 열기가 시작되면 null */
  async function analyze(files, nCh, my) {
    const t0 = Math.floor(files[0].startMs / BIN_MS) * BIN_MS;
    const tEnd = files.reduce((m, f) => Math.max(m, f.endMs), 0);
    const nBins = Math.ceil((tEnd - t0) / BIN_MS) + 1;
    const tl = { t0: t0, tEnd: tEnd, nBins: nBins, spec: [], met: [], cov: new Float32Array(nBins) };
    for (let c = 0; c < nCh; c++) {
      tl.spec.push(new Uint8Array(nBins * NF));
      const m = {};
      for (const k of DSP.METRICS) m[k] = new Float32Array(nBins).fill(NaN);
      tl.met.push(m);
    }
    const totalRecs = files.reduce((s, f) => s + f.h.nRecords, 0);
    const useCache = hasStore() && S.origin !== 'demo';
    const tlBase = t0 / BIN_MS;
    let doneRecs = 0, reused = 0;
    for (let fi = 0; fi < files.length; fi++) {
      const f = files[fi];
      let pf = null;
      if (useCache) {
        try { pf = await Store.getFile(anKey(f, nCh)); } catch (e) { pf = null; }
        if (my !== S.loadToken) return null;
        if (!anValid(pf, f, nCh)) pf = null;
      }
      if (pf) {
        reused++;
        doneRecs += f.h.nRecords;
        if (fi % 8 === 0) { setProgress(doneRecs / totalRecs); setStatus('분석 중… 파일 ' + (fi + 1) + '/' + files.length); await tick(); if (my !== S.loadToken) return null; }
      } else {
        pf = await analyzeFile(f, nCh, my, async n => {
          doneRecs += n;
          setProgress(doneRecs / totalRecs);
          setStatus('분석 중… 파일 ' + (fi + 1) + '/' + files.length);
          await tick();
        });
        if (!pf || my !== S.loadToken) return null;
        if (useCache) { try { await Store.putFile(anKey(f, nCh), pf); } catch (e) { /* 저장 못 해도 계산 결과는 쓴다 */ } }
        if (my !== S.loadToken) return null;
      }
      // 시간축에 합친다. 같은 칸에 두 파일이 겹치면 더 많이 채워진 쪽(같으면 나중 것)을 남긴다
      for (let i = 0; i < pf.n; i++) {
        const g = pf.g0 - tlBase + i, cov = pf.cov[i];
        if (g < 0 || g >= nBins || !(cov > 0) || cov < tl.cov[g] - 0.02) continue;
        for (let c = 0; c < nCh; c++) {
          tl.spec[c].set(pf.spec[c].subarray(i * NF, (i + 1) * NF), g * NF);
          for (const k of DSP.METRICS) tl.met[c][k][g] = pf.met[c][k][i];
        }
        tl.cov[g] = cov;
      }
    }
    S.anReused = reused;
    return tl;
  }

  /* ---------- 앱 안 저장(마지막으로 본 기록)과 폴더 기억 ---------- */
  function libInfo(t) { $('libinfo').textContent = t; $('libinfo').hidden = !t; }
  const hasStore = () => typeof Store !== 'undefined';

  const blobSource = (name, b) => ({ name: name, size: b.size, stored: true, slice: (a, z) => b.slice(a, z).arrayBuffer() });
  /* USB에서 읽지 못할 때: 앱 안에 저장해 둔 같은 파일이 있으면 그것으로 바꿔 준다 */
  async function storedSource(f) {
    if (!hasStore() || (f.src && f.src.stored)) return null;
    try {
      const lib = await Store.get('lib');
      if (!lib || !lib.names) return null;
      const keys = lib.keys || lib.names;
      for (let i = 0; i < lib.names.length; i++) {
        if (lib.names[i] !== f.name) continue;
        const b = await Store.getFile(keys[i]);
        if (b && b.size === f.src.size) return blobSource(f.name, b);
      }
    } catch (e) { /* 없으면 없는 대로 */ }
    return null;
  }
  let saveGen = 0;                         // 저장을 새로 시작하거나 지울 때마다 올려, 진행 중이던 저장을 멈춘다
  async function pruneFiles(keep) {
    const ks = await Store.fileKeys();
    for (const k of ks) if (!keep.has(k) && String(k).slice(0, 3) !== 'an:') await Store.delFile(k);
  }
  /* 파일별 분석 결과 중 지금 묶음에 없는 파일 것을 지운다 */
  async function pruneAn(files) {
    const keep = new Set(files.map(anTail));
    const ks = await Store.fileKeys();
    for (const k of ks) {
      const t = String(k);
      if (t.slice(0, 3) === 'an:' && !keep.has(t.split('|').slice(3).join('|'))) await Store.delFile(k);
    }
  }
  /* 연 파일 전부(여러 날의 기록 포함)를 앱 안에 둔다. 분석 결과는 지금 보는 기록 것만 함께 둔다 */
  let poolSaving = false;
  async function savePool(files, pool) {
    if (!hasStore()) return;
    const gen = ++saveGen;
    const live = () => pool === S.poolToken && gen === saveGen;
    poolSaving = true;
    try {
      libInfo('앱에 저장하는 중…');
      const old = await Store.get('lib');
      await pruneFiles(new Set((old && (old.keys || old.names)) || []));     // 중단된 저장이 남긴 조각 정리
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => { /* 무시 */ });
      // 새 기록을 따로 다 쓴 뒤에 바꿔치기한다. 중간에 실패해도 앞서 저장한 기록은 남는다
      // 이미 저장되어 있는 파일(libKey)은 그대로 두고 새 파일만 쓴다
      const oldSet = new Set((old && (old.keys || old.names)) || []);
      const keys = files.map((f, i) => (f.libKey !== undefined && oldSet.has(f.libKey) ? f.libKey : gen + '-' + Date.now() + '|' + i + '|' + f.name));
      const todo = files.filter((f, i) => keys[i] !== f.libKey).length;
      let nNew = 0;
      for (let i = 0; i < files.length; i++) {
        if (keys[i] === files[i].libKey) continue;
        const buf = await files[i].src.slice(0, files[i].src.size);
        if (!live()) return;
        await Store.putFile(keys[i], new Blob([buf]));
        if (!live()) return;
        libInfo('앱에 저장하는 중… ' + (++nNew) + '/' + todo);
      }
      if (!live()) return;
      await Store.set('lib', { names: files.map(f => f.name), keys: keys, key: S.curKey, tl: S.tl,
        sesStart: S.files.length ? S.files[0].startMs : NaN, savedAt: Date.now() });
      if (gen !== saveGen) return;
      await pruneFiles(new Set(keys));
      await pruneAn(files);
      // 이제부터는 USB가 아니라 앱 안에 저장한 사본에서 읽는다(USB를 빼도 원본 뇌파가 보이게)
      for (let i = 0; i < files.length; i++) {
        const b = await Store.getFile(keys[i]);
        if (!live()) return;
        if (b && b.size === files[i].src.size) { files[i].src = blobSource(files[i].name, b); files[i].libKey = keys[i]; }
      }
      libInfo('연 기록 ' + files.length + '개 파일이 앱에 저장되어 있습니다(이번에 새로 받은 파일 ' + nNew + '개). 다음에는 USB 없이 앱만 열어도 바로 보입니다.');
    } catch (e) {
      libInfo('앱 안에 저장하지 못했습니다(' + ((e && e.message) || e) + '). 보는 데는 지장이 없습니다.');
    } finally { if (gen === saveGen) poolSaving = false; }
  }
  /* 다른 기록으로 바꿔 볼 때: 저장해 둔 묶음에서 "마지막으로 본 기록"과 그 분석 결과만 갱신 */
  async function rememberView(key, tl, sesStart) {
    if (!hasStore() || poolSaving) return;
    try {
      const lib = await Store.get('lib');
      if (!lib || !lib.keys || poolSaving || key !== S.curKey) return;
      lib.key = key; lib.tl = tl; lib.sesStart = sesStart;
      await Store.set('lib', lib);
    } catch (e) { /* 기억 못 해도 동작에는 지장 없음 */ }
  }

  async function restoreLibrary() {
    if (!hasStore()) return false;
    const my = S.loadToken;                  // 복원을 기다리는 사이 사용자가 다른 것을 열면 그쪽이 우선
    try {
      const lib = await Store.get('lib');
      if (!lib || !lib.names || !lib.names.length) return false;
      const keys = lib.keys || lib.names;
      const srcs = [];
      for (let i = 0; i < lib.names.length; i++) {
        const b = await Store.getFile(keys[i]);
        if (b) srcs.push(blobSource(lib.names[i], b));
      }
      if (!srcs.length || my !== S.loadToken) return false;
      await openSources(srcs, { origin: 'lib', cache: lib });
      return true;
    } catch (e) { return false; }
  }

  async function clearLibrary() {
    if (!hasStore()) return;
    ++saveGen; poolSaving = false;
    try { await Store.del('lib'); await Store.clearFiles(); libInfo('앱에 저장해 둔 기록을 지웠습니다.'); }
    catch (e) { libInfo('지우지 못했습니다: ' + ((e && e.message) || e)); }
  }

  async function scanDir(dir, depth, out) {
    for await (const ent of dir.values()) {
      if (ent.kind === 'file') { if (/\.edf$/i.test(ent.name)) out.push(ent); }
      else if (depth < 3) await scanDir(ent, depth + 1, out);
    }
  }

  async function openDir(handle) {
    const my = ++S.loadToken;
    $('warn').hidden = true;
    setStatus('폴더 ‘' + esc(handle.name) + '’ 안의 파일을 찾는 중…');
    try {
      const hs = [];
      await scanDir(handle, 0, hs);
      if (!hs.length) { setStatus('이 폴더에는 EDF 파일이 없습니다. USB의 <b>edf</b> 폴더를 골라 주세요.'); return; }
      const srcs = [];
      for (const h of hs) srcs.push(fileSource(await h.getFile()));
      if (my !== S.loadToken) return;
      await openSources(srcs, { origin: 'folder' });
    } catch (e) {
      if (my !== S.loadToken) return;
      setProgress(null);
      setStatus('폴더를 읽지 못했습니다(' + esc((e && e.message) || e) + '). USB가 꽂혀 있는지 확인하고, 안 되면 ‘폴더’로 다시 골라 주세요.');
    }
  }

  async function pickDir() {
    let h;
    try { h = await window.showDirectoryPicker({ id: 'sedline-edf', mode: 'read' }); }
    catch (e) {
      if (e && e.name !== 'AbortError') setStatus('폴더를 열지 못했습니다(' + esc(e.message || e.name) + '). ‘파일’ 단추로 여러 파일을 한꺼번에 골라 주세요.');
      return;
    }
    if (hasStore()) Store.set('dir', h).then(() => showRedir(h.name)).catch(() => { /* 기억 못 해도 동작 */ });
    openDir(h);
  }

  async function reopenDir() {
    try {
      const h = await Store.get('dir');
      if (!h) { $('redir').hidden = true; return; }
      let p = await h.queryPermission({ mode: 'read' });
      if (p !== 'granted') p = await h.requestPermission({ mode: 'read' });
      if (p !== 'granted') { setStatus('폴더 접근이 허용되지 않았습니다.'); return; }
      openDir(h);
    } catch (e) {
      setStatus('지난 폴더를 다시 열지 못했습니다(' + esc((e && e.message) || e) + '). ‘폴더’로 다시 골라 주세요.');
    }
  }

  function showRedir(name) {
    $('redir').textContent = '↻ ' + name;
    $('redir').title = '지난번 폴더(' + name + ')를 다시 읽기';
    $('redir').hidden = false;
  }

  function showNotes(notes) {
    $('warn').hidden = !notes.length;
    $('warn').textContent = notes.join('\n');
  }

  function summarize(notes) {
    const fl = S.files, tl = S.tl;
    const rec = recSeconds(fl);
    const fsSet = Array.from(new Set(fl.map(f => f.h.fs.toFixed(1))));
    setStatus('<b>' + fmtDate(fl[0].startMs) + ' ' + fmtTime(fl[0].startMs) + ' ~ ' +
      (fmtDate(tl.tEnd) !== fmtDate(fl[0].startMs) ? fmtDate(tl.tEnd) + ' ' : '') + fmtTime(tl.tEnd) + '</b> · 파일 ' + fl.length +
      '개 · 기록 ' + fmtDur(rec) + ' · ' + fsSet.join('/') + ' Hz · ' + esc(S.labels.join(', ')));
    const msgs = notes.slice();
    if (fsSet.length > 1) msgs.push('파일마다 표본 속도가 다릅니다(' + fsSet.join(', ') + ' Hz). 기록 중 화면 속도 설정이 바뀐 것으로 보입니다.');
    if (S.sideGuess) msgs.push('채널 이름으로 좌우를 구분하지 못해 1·3번째를 왼쪽, 2·4번째를 오른쪽으로 가정했습니다.');
    // 전체 잘림 비율
    let cs = 0, cn = 0;
    for (let c = 0; c < S.nCh; c++) {
      const a = tl.met[c].clip;
      for (let i = 0; i < a.length; i++) if (!isNaN(a[i])) { cs += a[i] * tl.cov[i]; cn += tl.cov[i]; }
    }
    const clipPct = cn ? 100 * cs / cn : 0;
    if (clipPct >= 0.5) msgs.push('전체 표본의 ' + clipPct.toFixed(1) + '%가 기록 범위 끝에서 잘렸습니다. 네 채널이 화면 하나의 세로축을 나눠 쓰기 때문에 채널마다 잘리는 한계가 다릅니다(아래 ‘파일 정보’). 장비의 화면 진폭 설정(µV/mm)을 키우면 줄어듭니다.');
    showNotes(msgs);
    const h0 = fl[0].h;
    const sgn = v => (v > 0 ? '+' : '') + v;
    let html = '<div>채널별 잘림 한계(µV): ' + h0.eeg.slice(0, S.nCh).map(s =>
      esc(s.label) + ' ' + sgn(s.physMin) + ' ~ ' + sgn(s.physMax)).join(' · ') + '</div>';
    const step = Math.abs(h0.eeg[0].scale);
    html += '<div>저장 단계: ' + (step >= 0.1 ? step.toFixed(2) : step.toPrecision(2)) + ' µV (이보다 작은 변화는 구분되지 않습니다)</div>';
    if (step >= 1) msgs.push('이 기록은 ' + step.toFixed(2) + ' µV 단계로 저장되어 있습니다. 진폭이 몇 µV뿐인 낮은 뇌파는 계단 모양으로 보이고 DSA가 실제보다 평평하게 나올 수 있습니다.');
    showNotes(msgs);
    html += '<div>전체 잘림 비율: ' + clipPct.toFixed(2) + '%</div>';
    html += fl.map(f => '<div>' + esc(f.name) + ' — ' + fmtDate(f.startMs) + ' ' + fmtTime(f.startMs, true) + ', ' +
      fmtDur(f.h.durationSec) + ', ' + f.h.fs.toFixed(3) + ' Hz</div>').join('');
    $('fileinfo').innerHTML = html;
  }

  /* 색 범위 자동: 1~30 Hz 값의 5·99.5 백분위 */
  function autoDb() {
    const hist = new Uint32Array(256);
    let n = 0;
    for (const sp of S.tl.spec) {
      for (let b = 0; b < S.tl.nBins; b++) {
        const o = b * NF;
        if (!sp[o + 4]) continue;
        for (let g = 2; g <= 60; g++) { hist[sp[o + g]]++; n++; }
      }
    }
    if (!n) { S.dbLo = -10; S.dbHi = 30; }
    else {
      const q = p => { let acc = 0; for (let i = 1; i < 256; i++) { acc += hist[i]; if (acc >= p * n) return DSP.byteToDb(i); } return 60; };
      S.dbLo = Math.floor(q(0.05)); S.dbHi = Math.ceil(q(0.995));
      if (S.dbHi - S.dbLo < 10) S.dbHi = S.dbLo + 10;
    }
    $('dblo').value = S.dbLo; $('dbhi').value = S.dbHi;
  }

  /* ---------- 시간 범위 ---------- */
  function totalSpan() { return S.tl.tEnd - S.tl.t0; }
  function clampView() {
    const tot = totalSpan();
    if (S.viewSpan > tot || S.viewSpan <= 0) S.viewSpan = tot;
    S.viewStart = Math.max(S.tl.t0, Math.min(S.viewStart, S.tl.tEnd - S.viewSpan));
  }
  function applySpan() {
    const v = Number($('span').value) * 1000;
    const center = S.rawT + pageMs() / 2;
    S.viewSpan = v > 0 ? v : totalSpan();
    S.viewStart = center - S.viewSpan / 2;
    clampView();
  }
  function pageMs() { return Number($('page').value) * 1000; }
  function keepCursorVisible() {
    if (S.rawT < S.viewStart || S.rawT + pageMs() > S.viewStart + S.viewSpan) {
      S.viewStart = S.rawT + pageMs() / 2 - S.viewSpan / 2;
      clampView();
      return true;
    }
    return false;
  }

  /* ---------- DSA ---------- */
  function rowsDef() {
    if ($('rows').value === 'lr') {
      const L = [], R = [];
      S.sides.forEach((s, i) => (s === 'L' ? L : R).push(i));
      const out = [];
      if (L.length) out.push({ label: '왼쪽', ch: L, color: COLORS[0] });
      if (R.length) out.push({ label: '오른쪽', ch: R, color: COLORS[1] });
      return out;
    }
    return S.labels.map((l, i) => ({ label: l, ch: [i], color: COLORS[i] }));
  }
  const AXIS_H = 18, LEFT = 0;
  let off = null;

  function drawDSA() {
    const f = fit($('dsa')), ctx = f.ctx, w = f.w, h = f.h;
    ctx.fillStyle = '#0a0d12'; ctx.fillRect(0, 0, w, h);
    if (!S.tl) return;
    const tl = S.tl, rows = rowsDef();
    const fMax = Number($('fmax').value), nf = Math.round(fMax / DSP.GRID.df) + 1;
    const W = Math.min(2400, Math.max(1, Math.round(w * f.dpr)));
    if (!off) off = document.createElement('canvas');
    off.width = W; off.height = nf;
    const octx = off.getContext('2d');
    const rowH = (h - AXIS_H) / rows.length;
    const lo = S.dbLo, range = Math.max(1, S.dbHi - S.dbLo);
    const showSef = $('sef').checked;
    ctx.imageSmoothingEnabled = false;
    rows.forEach((row, ri) => {
      const img = octx.createImageData(W, nf), px = img.data;
      const sefY = new Float32Array(W).fill(NaN);
      for (let x = 0; x < W; x++) {
        let b0 = Math.floor((S.viewStart + x / W * S.viewSpan - tl.t0) / BIN_MS);
        let b1 = Math.ceil((S.viewStart + (x + 1) / W * S.viewSpan - tl.t0) / BIN_MS);
        if (b1 <= b0) b1 = b0 + 1;
        b0 = Math.max(0, b0); b1 = Math.min(tl.nBins, b1);
        const stride = Math.max(1, Math.floor((b1 - b0) / 48));
        let ss = 0, sn = 0;
        for (let g = 0; g < nf; g++) {
          let sum = 0, cnt = 0;
          for (const c of row.ch) {
            const sp = tl.spec[c];
            for (let b = b0; b < b1; b += stride) { const v = sp[b * NF + g]; if (v) { sum += POW[v]; cnt++; } }
          }
          const o = ((nf - 1 - g) * W + x) * 4;
          if (cnt) {
            // 여러 칸·채널은 파워(선형)로 평균한 뒤 dB로 바꾼다
            let k = Math.round((10 * Math.log10(sum / cnt) - lo) / range * 255);
            k = k < 0 ? 0 : k > 255 ? 255 : k;
            px[o] = LUT[k * 3]; px[o + 1] = LUT[k * 3 + 1]; px[o + 2] = LUT[k * 3 + 2];
          } else { px[o] = 26; px[o + 1] = 30; px[o + 2] = 36; }
          px[o + 3] = 255;
        }
        if (showSef) {
          for (const c of row.ch) {
            const a = tl.met[c].sef;
            for (let b = b0; b < b1; b += stride) if (!isNaN(a[b])) { ss += a[b]; sn++; }
          }
          if (sn) sefY[x] = ss / sn;
        }
      }
      octx.putImageData(img, 0, 0);
      const top = ri * rowH;
      ctx.drawImage(off, 0, 0, W, nf, LEFT, top, w - LEFT, rowH - 2);
      if (showSef) {
        ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 1.2; ctx.beginPath();
        let pen = false;
        for (let x = 0; x < W; x++) {
          if (isNaN(sefY[x]) || sefY[x] > fMax) { pen = false; continue; }
          const X = (x + 0.5) / W * w, Y = top + (1 - sefY[x] / fMax) * (rowH - 2);
          if (pen) ctx.lineTo(X, Y); else { ctx.moveTo(X, Y); pen = true; }
        }
        ctx.stroke();
      }
      // 채널 이름과 주파수 눈금
      ctx.font = '10px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'right';
      for (let fq = 10; fq < fMax; fq += 10) {
        const Y = top + (1 - fq / fMax) * (rowH - 2);
        ctx.fillStyle = 'rgba(255,255,255,.35)'; ctx.fillRect(w - 6, Y, 6, 1);
        ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.fillText(fq + ' Hz', w - 8, Y);
      }
      ctx.textAlign = 'left';
    });
    drawTimeAxis(ctx, w, h - AXIS_H, AXIS_H);
    drawCursor();
  }

  function drawTimeAxis(ctx, w, y, hgt) {
    const steps = [60, 300, 600, 1800, 3600, 7200, 21600, 43200, 86400];
    const spanS = S.viewSpan / 1000;
    let step = steps[steps.length - 1];
    for (const s of steps) if (spanS / s <= Math.max(3, w / 70)) { step = s; break; }
    ctx.fillStyle = '#10151c'; ctx.fillRect(0, y, w, hgt);
    ctx.font = '11px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
    const d0 = new Date(S.viewStart);
    const dayStart = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()).getTime();
    let t = dayStart + Math.ceil((S.viewStart - dayStart) / (step * 1000)) * step * 1000;
    for (; t <= S.viewStart + S.viewSpan; t += step * 1000) {
      const X = (t - S.viewStart) / S.viewSpan * w;
      ctx.fillStyle = 'rgba(255,255,255,.4)'; ctx.fillRect(X, y, 1, 4);
      const d = new Date(t);
      const midnight = d.getHours() === 0 && d.getMinutes() === 0;
      ctx.fillStyle = midnight ? '#ffcc80' : '#c9d4e0';
      if (X > 18 && X < w - 18) ctx.fillText(midnight ? (d.getMonth() + 1) + '/' + d.getDate() : fmtTime(t), X, y + hgt / 2 + 2);
    }
    ctx.textAlign = 'left';
  }

  function drawCursorBase() {
    const f = fit($('dsaov')), ctx = f.ctx;
    if (!S.tl) return;
    const x0 = (S.rawT - S.viewStart) / S.viewSpan * f.w;
    const x1 = (S.rawT + pageMs() - S.viewStart) / S.viewSpan * f.w;
    if (x1 < 0 || x0 > f.w) return;
    ctx.fillStyle = 'rgba(255,255,255,.22)';
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), f.h - AXIS_H);
    // 지시선: 검은 바탕 위에 흰 선(발작 표시·밝은 DSA 위에서도 보이게)
    const xr = Math.round(x0), hh = f.h - AXIS_H;
    ctx.fillStyle = '#000'; ctx.fillRect(xr - 2, 0, 4, hh);
    ctx.fillStyle = S.grab ? '#4fc3f7' : '#ffe600'; ctx.fillRect(xr - 1, 0, 2, hh);   // 노랑: 발작 표시의 흰 테두리와 구분
    // 손잡이(끌어서 옮길 수 있음): 위아래에 큰 세모
    ctx.lineWidth = 2; ctx.strokeStyle = '#000';
    ctx.beginPath(); ctx.moveTo(x0 - 9, 0); ctx.lineTo(x0 + 9, 0); ctx.lineTo(x0, 13); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x0 - 9, hh); ctx.lineTo(x0 + 9, hh); ctx.lineTo(x0, hh - 13); ctx.closePath(); ctx.fill(); ctx.stroke();
    if (S.grab) {
      const text = fmtTime(S.rawT, true);
      ctx.font = '700 13px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
      const tw = ctx.measureText(text).width + 12, bx = x0 + 14 + tw > f.w ? x0 - 14 - tw : x0 + 14;
      ctx.fillStyle = '#4fc3f7'; ctx.fillRect(bx, 18, tw, 22);
      ctx.fillStyle = '#06202c'; ctx.fillText(text, bx + 6, 29.5);
    }
  }
  function drawCursor() { const f = fit($('dsaov')); f.ctx.clearRect(0, 0, f.w, f.h); if (S.tl) { drawAutoDSA(f.ctx, f.w); drawMarksDSA(f.ctx, f.w, f.h); drawNewLine(f.ctx, f.w, f.h); drawCursorBase(); drawRowLabels(f.ctx, f.h); drawEdge(f.ctx, f.w, f.h); } }
  /* 채널 이름은 SEF 선·커서·후보 띠보다 위에, 불투명한 바탕으로 그린다 */
  function drawRowLabels(ctx, h) {
    const rows = rowsDef(), rowH = (h - AXIS_H) / rows.length;
    ctx.font = '700 12px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    rows.forEach((row, ri) => {
      const text = row.label.replace(/^EEG\s+/i, ''), y = ri * rowH + 12, tw = ctx.measureText(text).width + 12;
      ctx.fillStyle = '#0a0d12'; ctx.fillRect(3, y, tw, 18);
      ctx.fillStyle = row.color; ctx.fillRect(3, y, 3, 18);
      ctx.fillStyle = '#fff'; ctx.fillText(text, 10, y + 9.5);
    });
  }
  function drawEdge(ctx, w, h) {
    if (S.hold) {                                             // 길게 눌러 화면 이동 중임을 알린다
      ctx.strokeStyle = '#4fc3f7'; ctx.lineWidth = 3; ctx.strokeRect(1.5, 1.5, w - 3, h - AXIS_H - 3);
      if (!S.edge) {
        const text = '◀ 끌어서 시간 이동 ▶';
        ctx.font = '600 13px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
        const tw = ctx.measureText(text).width + 20, y = (h - AXIS_H) / 2 - 14;
        ctx.fillStyle = 'rgba(16,21,28,.85)'; ctx.fillRect(w / 2 - tw / 2, y, tw, 28);
        ctx.fillStyle = '#4fc3f7'; ctx.fillText(text, w / 2, y + 14);
        ctx.textAlign = 'left';
      }
    }
    const e = S.edge;
    if (!e) return;
    ctx.font = '600 13px system-ui, sans-serif'; ctx.textBaseline = 'middle';
    const tw = Math.min(w - 16, ctx.measureText(e.text).width + 20), x = e.dir < 0 ? 8 : w - 8 - tw, y = (h - AXIS_H) / 2 - 16;
    ctx.fillStyle = e.ready ? 'rgba(79,195,247,.95)' : 'rgba(16,21,28,.9)'; ctx.fillRect(x, y, tw, 32);
    ctx.strokeStyle = '#4fc3f7'; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, tw - 1, 31);
    ctx.fillStyle = e.ready ? '#06202c' : '#e6edf3'; ctx.textAlign = 'left';
    ctx.fillText(e.text, x + 10, y + 16, tw - 20);
  }

  /* ---------- 추세 ---------- */
  function metricSeries() {
    const m = $('metric').value, tl = S.tl, rows = rowsDef();
    const avg = (chs, fn) => b => {
      let s = 0, n = 0;
      for (const c of chs) { const v = fn(tl.met[c], b); if (!isNaN(v) && isFinite(v)) { s += v; n++; } }
      return n ? s / n : NaN;
    };
    if (m === 'asym') {
      const L = [], R = [];
      S.sides.forEach((s, i) => (s === 'L' ? L : R).push(i));
      const fl = avg(L, (q, b) => q.total[b]), fr = avg(R, (q, b) => q.total[b]);
      return { unit: '%', fixed: [-100, 100], zero: true,
        lines: [{ label: '(오른쪽−왼쪽)/(합) · 양수 = 오른쪽 파워가 큼', color: '#ffd54f', at: b => { const l = fl(b), r = fr(b); return (r - l) / (r + l) * 100; } }] };
    }
    const defs = {
      sef: { unit: 'Hz', fixed: [0, 30], fn: (q, b) => q.sef[b] },
      power: { unit: 'dB', fn: (q, b) => 10 * Math.log10(q.total[b]) },
      adr: { unit: '', min0: true, fn: (q, b) => q.alpha[b] / q.delta[b] },
      sr: { unit: '%', fixed: [0, 100], fn: (q, b) => q.sr[b] * 100 },
      clip: { unit: '%', fixed: [0, 100], fn: (q, b) => q.clip[b] * 100 }
    };
    const d = defs[m];
    return { unit: d.unit, fixed: d.fixed, min0: d.min0, lines: rows.map(r => ({ label: r.label, color: r.color, at: avg(r.ch, d.fn) })) };
  }

  function drawTrend() {
    const f = fit($('trend')), ctx = f.ctx, w = f.w, h = f.h;
    ctx.fillStyle = '#0a0d12'; ctx.fillRect(0, 0, w, h);
    if (!S.tl) return;
    const tl = S.tl, ms = metricSeries();
    const W = Math.max(1, Math.round(w));
    const cols = ms.lines.map(l => {
      const a = new Float32Array(W).fill(NaN);
      for (let x = 0; x < W; x++) {
        let b0 = Math.floor((S.viewStart + x / W * S.viewSpan - tl.t0) / BIN_MS);
        let b1 = Math.ceil((S.viewStart + (x + 1) / W * S.viewSpan - tl.t0) / BIN_MS);
        if (b1 <= b0) b1 = b0 + 1;
        b0 = Math.max(0, b0); b1 = Math.min(tl.nBins, b1);
        let s = 0, n = 0;
        for (let b = b0; b < b1; b++) { const v = l.at(b); if (!isNaN(v) && isFinite(v)) { s += v; n++; } }
        if (n) a[x] = s / n;
      }
      return a;
    });
    let lo, hi;
    if (ms.fixed) { lo = ms.fixed[0]; hi = ms.fixed[1]; }
    else {
      lo = Infinity; hi = -Infinity;
      for (const a of cols) for (let x = 0; x < W; x++) if (!isNaN(a[x])) { if (a[x] < lo) lo = a[x]; if (a[x] > hi) hi = a[x]; }
      if (!isFinite(lo)) { lo = 0; hi = 1; }
      if (ms.min0) lo = 0;
      if (hi - lo < 1e-6) hi = lo + 1;
      const pad = (hi - lo) * 0.08; hi += pad; if (!ms.min0) lo -= pad;
    }
    const top = 6, bot = h - 6, Y = v => bot - (v - lo) / (hi - lo) * (bot - top);
    ctx.strokeStyle = 'rgba(255,255,255,.12)'; ctx.lineWidth = 1;
    ctx.font = '10px system-ui, sans-serif'; ctx.fillStyle = '#93a1b1'; ctx.textBaseline = 'middle';
    for (let i = 0; i <= 2; i++) {
      const v = lo + (hi - lo) * i / 2, y = Y(v);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      ctx.fillText((Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(1)) + (ms.unit ? ' ' + ms.unit : ''), 4, i === 0 ? y - 6 : i === 2 ? y + 6 : y - 6);
    }
    cols.forEach((a, i) => {
      ctx.strokeStyle = ms.lines[i].color; ctx.lineWidth = 1.4; ctx.beginPath();
      let pen = false;
      for (let x = 0; x < W; x++) {
        if (isNaN(a[x])) { pen = false; continue; }
        const y = Math.max(top, Math.min(bot, Y(a[x])));
        if (pen) ctx.lineTo(x + 0.5, y); else { ctx.moveTo(x + 0.5, y); pen = true; }
      }
      ctx.stroke();
    });
    const cx = (S.rawT - S.viewStart) / S.viewSpan * w;
    if (cx >= 0 && cx <= w) { ctx.fillStyle = 'rgba(255,255,255,.8)'; ctx.fillRect(Math.round(cx), 0, 1, h); }
    $('legend').innerHTML = ms.lines.map(l => '<span><i style="background:' + l.color + '"></i>' + esc(l.label) + '</span>').join('');
  }

  /* ---------- 원본 뇌파 ---------- */
  function fileAt(t) {
    // 시간이 겹치는 파일이 있으면 DSA와 같게 나중 파일을 쓴다
    for (let i = S.files.length - 1; i >= 0; i--) { const f = S.files[i]; if (t >= f.startMs && t < f.endMs) return f; }
    return null;
  }

  /* 지금 들고 있는 원본 구간이 현재 쪽을 덮는가 */
  function rawCovers(cand) {
    const r = cand || S.raw, f = fileAt(S.rawT);
    if (!r || !f) return !r && !f;
    if (r.f !== f) return false;
    const a = (S.rawT - f.startMs) / 1000 * r.fs, b = a + pageMs() / 1000 * r.fs;
    const total = f.h.nRecords * f.h.spr;
    return (r.first === 0 || r.first <= a - 2 * r.fs) && r.first + r.len >= Math.min(total, b);
  }

  /* 끌어서 넘길 때 끊기지 않도록 현재 쪽의 앞뒤 한 쪽씩을 함께 읽어 둔다 */
  async function loadRawOnce() {
    const f = fileAt(S.rawT);
    if (!f) { S.raw = null; drawRaw(); return; }
    const h = f.h, fs = h.fs, spr = h.spr;
    const pageN = pageMs() / 1000 * fs;
    const sT = (S.rawT - f.startMs) / 1000 * fs;
    const sA = Math.max(0, Math.floor(sT - pageN) - Math.round(4 * fs));  // 필터가 안정될 여유 4초
    const sB = Math.min(h.nRecords * spr, Math.ceil(sT + 2 * pageN) + 2);
    const r0 = Math.floor(sA / spr), r1 = Math.min(h.nRecords, Math.ceil(sB / spr));
    if (r1 <= r0) { S.raw = null; drawRaw(); return; }
    let buf;
    const a0 = h.headerBytes + r0 * h.recordBytes, a1 = h.headerBytes + r1 * h.recordBytes;
    try { buf = await f.src.slice(a0, a1); }
    catch (e) {
      const alt = await storedSource(f);                                   // USB를 뺐으면 앱 안의 사본으로
      try { if (!alt) throw e; f.src = alt; buf = await alt.slice(a0, a1); }
      catch (e2) { S.raw = null; drawRaw(poolSaving ? '파일을 읽지 못했습니다. 앱에 저장하는 중에 USB를 뺀 것 같습니다. USB를 다시 꽂고 ‘↻ edf’를 눌러 주세요' : '파일을 읽지 못했습니다. USB를 다시 꽂고 ‘↻ edf’를 눌러 주세요'); return; }
    }
    if (S.files.indexOf(f) < 0) return;                                    // 그 사이 다른 기록을 열었음
    const dig = EDF.decodeRecords(buf, h, r1 - r0);
    const ch = dig.slice(0, S.nCh).map((d, i) => EDF.toPhysical(d, h.eeg[i]));
    const got = { f: f, fs: fs, first: r0 * spr, len: ch[0].x.length, ch: ch };
    if (!rawCovers(got) && S.raw && rawCovers()) { drawRaw(); return; }   // 늦게 온 다른 위치의 응답으로 지금 화면을 덮지 않는다
    S.raw = got;
    drawRaw();
  }
  async function loadRaw() {
    if (S.rawBusy) { S.rawAgain = true; return; }
    S.rawBusy = true;
    try {
      let tries = 0;
      do { S.rawAgain = false; await loadRawOnce(); } while (S.rawAgain || (!rawCovers() && ++tries < 3));
    } finally { S.rawBusy = false; }
  }

  function traces() {
    const m = $('montage').value, raw = S.raw;
    const L = [], R = [];
    S.sides.forEach((s, i) => (s === 'L' ? L : R).push(i));
    let defs = [];
    if (m === 'lr') for (let i = 0; i < Math.min(L.length, R.length); i++) defs.push([L[i], R[i]]);
    else if (m === 'ap') { if (L.length > 1) defs.push([L[0], L[1]]); if (R.length > 1) defs.push([R[0], R[1]]); }
    if (!defs.length) defs = S.labels.map((l, i) => [i, -1]);
    const hp = Number($('hp').value), lp = Number($('lp').value), notch = $('notch').checked ? 60 : 0;
    const key = [m, hp, lp, notch].join('|');
    if (S.trc && S.trc.raw === raw && S.trc.key === key) return S.trc.tr;       // 끌어 넘길 때마다 다시 거르지 않는다
    const tr = defs.map(d => {
      const a = raw.ch[d[0]], x = new Float32Array(a.x), clip = new Uint8Array(a.clip);
      if (d[1] >= 0) {
        const b = raw.ch[d[1]];
        for (let i = 0; i < x.length; i++) { x[i] -= b.x[i]; clip[i] |= b.clip[i]; }
      }
      DSP.displayFilter(x, raw.fs, hp, lp, notch);
      return { label: d[1] >= 0 ? S.labels[d[0]] + '−' + S.labels[d[1]] : S.labels[d[0]], color: COLORS[d[0]], x: x, clip: clip };
    });
    S.trc = { raw: raw, key: key, tr: tr };
    return tr;
  }

  function drawRaw(msg) {
    const f = fit($('raw')), ctx = f.ctx, w = f.w, h = f.h;
    ctx.fillStyle = '#0a0d12'; ctx.fillRect(0, 0, w, h);
    if (!S.tl) return;
    const pageS = pageMs() / 1000;
    $('rawinfo').textContent = fmtDate(S.rawT) + ' ' + fmtTime(S.rawT, true) + ' ~ ' + fmtTime(S.rawT + pageMs(), true) +
      (S.raw ? ' · ' + S.raw.f.name + ' (' + (S.files.indexOf(S.raw.f) + 1) + '/' + S.files.length + ')' : '');
    syncJump();
    // 1초 격자
    const phase = (S.rawT % 1000) / 1000;
    ctx.font = '10px system-ui, sans-serif'; ctx.textBaseline = 'bottom'; ctx.textAlign = 'center';
    for (let s = Math.ceil(phase) - phase; s <= pageS; s += 1) {
      const X = s / pageS * w;
      const sec = new Date(S.rawT + s * 1000).getSeconds();
      ctx.fillStyle = sec % 5 === 0 ? 'rgba(255,255,255,.22)' : 'rgba(255,255,255,.08)';
      ctx.fillRect(Math.round(X), 0, 1, h);
      if (sec % 5 === 0 && X > 12 && X < w - 12) { ctx.fillStyle = '#93a1b1'; ctx.fillText(':' + p2(sec), X, h - 1); }
    }
    ctx.textAlign = 'left';
    drawMarksRaw(ctx, w, h);
    if (!S.raw) {
      ctx.fillStyle = '#93a1b1'; ctx.font = '14px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
      ctx.fillText(typeof msg === 'string' ? msg : (fileAt(S.rawT) ? '읽는 중…' : '이 시각에는 기록이 없습니다'), w / 2, h / 2);
      ctx.textAlign = 'left';
      return;
    }
    const raw = S.raw, tr = traces(), uv = Number($('gain').value);
    const laneH = (h - 14) / tr.length;
    const sT = (S.rawT - raw.f.startMs) / 1000 * raw.fs - raw.first;      // 화면 왼쪽 끝에 해당하는 표본 위치
    const pxPer = w / (pageS * raw.fs);
    tr.forEach((t, k) => {
      const mid = laneH * (k + 0.5), sc = laneH / (2 * uv), lim = laneH * 0.75;
      ctx.fillStyle = 'rgba(255,255,255,.10)'; ctx.fillRect(0, Math.round(mid), w, 1);
      const i0 = Math.max(0, Math.floor(sT)), i1 = Math.min(t.x.length - 1, Math.ceil(sT + pageS * raw.fs));
      const yOf = i => { const d = t.x[i] * sc; return mid + (d > lim ? lim : d < -lim ? -lim : d); };    // 뇌파 관례: 음(−)이 위쪽
      ctx.strokeStyle = t.color; ctx.lineWidth = 1; ctx.lineJoin = 'round'; ctx.beginPath();
      for (let i = i0; i <= i1; i++) {
        const X = (i - sT) * pxPer;
        if (i === i0) ctx.moveTo(X, yOf(i)); else ctx.lineTo(X, yOf(i));
      }
      ctx.stroke();
      // 잘린 구간은 빨간색으로 덧그림
      ctx.strokeStyle = '#ff5252'; ctx.lineWidth = 2; ctx.beginPath();
      let pen = false;
      for (let i = i0; i <= i1; i++) {
        if (!t.clip[i]) { pen = false; continue; }
        const X = (i - sT) * pxPer;
        if (pen) ctx.lineTo(X, yOf(i)); else { ctx.moveTo(X - 0.5, yOf(i)); ctx.lineTo(X + 0.5, yOf(i)); pen = true; }
      }
      ctx.stroke();
      ctx.font = '600 12px system-ui, sans-serif'; ctx.textBaseline = 'top';
      ctx.fillStyle = 'rgba(10,13,18,.75)'; ctx.fillRect(2, mid - laneH / 2 + 2, ctx.measureText(t.label).width + 8, 16);
      ctx.fillStyle = t.color; ctx.fillText(t.label, 6, mid - laneH / 2 + 4);
    });
    // 눈금 막대
    const barH = laneH / 2;
    ctx.fillStyle = '#e6edf3'; ctx.fillRect(w - 8, laneH / 2 - barH, 2, barH);
    ctx.font = '10px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'right';
    ctx.fillText(uv + ' µV', w - 12, laneH / 2 - barH / 2);
    ctx.textAlign = 'left';
    const endMs = raw.f.endMs;
    if (S.rawT + pageMs() > endMs) {
      const X = (endMs - S.rawT) / pageMs() * w;
      ctx.fillStyle = 'rgba(147,161,177,.15)'; ctx.fillRect(X, 0, w - X, h);
    }
  }

  function gotoRaw(t, scrub) {
    const tl = S.tl;
    S.rawT = Math.max(tl.t0, Math.min(t, tl.tEnd - 1000));
    if (!scrub && !fileAt(S.rawT)) {                    // 공백에서 시작하지만 쪽 안에 기록이 시작되면 그 시작점으로
      const nx = S.files.find(f => f.startMs > S.rawT && f.startMs < S.rawT + pageMs());
      if (nx) S.rawT = nx.startMs;
    }
    if (keepCursorVisible()) { drawDSA(); drawTrend(); } else { drawCursor(); drawTrend(); }
    if (rawCovers()) drawRaw(); else loadRaw();
  }
  function pageBy(dir) {
    if (!S.tl) return;
    const cur = fileAt(S.rawT);
    let t = S.rawT + dir * pageMs();
    if (dir > 0) {
      if (!cur) {                                             // 공백에 있으면 다음 기록의 시작으로
        const nx = S.files.find(f => f.startMs > S.rawT);
        if (!nx) return;
        t = nx.startMs;
      } else if (t >= cur.endMs - 50) {                       // 이 쪽에서 파일이 끝남: 다음 파일을 처음부터 보여 준다
        const nx = S.files.find(f => f !== cur && f.endMs > cur.endMs && f.startMs >= cur.startMs);
        if (!nx) return;
        t = Math.max(nx.startMs, cur.endMs);
      }
    } else if (cur && t < cur.startMs && S.rawT > cur.startMs + 50) {
      t = cur.startMs;                                        // 파일의 첫 쪽을 건너뛰지 않는다
    } else if (!fileAt(t)) {
      const prev = S.files.filter(f => f.endMs <= S.rawT + 50).pop();                // 앞 기록의 마지막 쪽으로
      if (!prev) return;
      t = Math.max(prev.startMs, prev.endMs - pageMs());
    }
    gotoRaw(t);
  }

  /* ---------- 판독: 표시(소견) 남기기와 판독문 ---------- */
  const MARK_TYPES = [
    ['sz', '발작 의심', '#ff5252'], ['pd', '주기 방전', '#ffb74d'], ['rda', '리듬성 델타', '#ba68c8'],
    ['sw', '극서파·예파', '#f06292'], ['bs', '버스트 억제', '#4fc3f7'], ['sup', '억제·저진폭', '#90a4ae'],
    ['slow', '서파', '#81c784'], ['art', '잡음', '#a1887f'], ['etc', '기타', '#e6edf3']
  ];
  const MARK_KEY = 'sedline-eeg-marks', REPORT_KEY = 'sedline-eeg-reports';
  let marks = [], reports = [], editing = null, repTimer = 0;
  const mtype = k => MARK_TYPES.find(t => t[0] === k) || MARK_TYPES[MARK_TYPES.length - 1];
  function readList(key) {
    try { const a = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function writeList(key, a) {
    try { localStorage.setItem(key, JSON.stringify(a)); return true; }
    catch (e) { repMsg('이 기기에 저장하지 못했습니다. 판독문을 복사해 따로 보관하세요.'); return false; }
  }
  function repMsg(t) { $('repmsg').textContent = t; $('repmsg').hidden = !t; }
  /* 표시는 절대 시각으로 저장하고, 지금 연 기록의 시간 범위에 걸치는 것만 보여 준다 */
  function sesMarks() {
    if (!S.tl) return [];
    const names = new Set(S.files.map(f => f.name));
    return marks.filter(m => m.t1 > S.tl.t0 && m.t0 < S.tl.tEnd && (!m.file || names.has(m.file))).sort((a, b) => a.t0 - b.t0);
  }
  function sesReport() {
    if (!S.tl) return null;
    let best = null, bestOv = 0;
    const names = new Set(S.files.map(f => f.name));
    for (const r of reports) {
      if (r.files && !r.files.some(n => names.has(n))) continue;         // 시각이 겹쳐도 파일이 하나도 같지 않으면 다른 기록
      const ov = Math.min(r.t1, S.tl.tEnd) - Math.max(r.t0, S.tl.t0);
      if (ov > bestOv) { best = r; bestOv = ov; }
    }
    return best;
  }
  const md = ms => { const d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate(); };
  function fmtSpan(a, b) { return md(a) + ' ' + fmtTime(a, true) + ' ~ ' + (md(a) !== md(b) ? md(b) + ' ' : '') + fmtTime(b, true); }
  function fmtLen(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return s + '초';
    if (s < 3600) return Math.floor(s / 60) + '분' + (s % 60 ? ' ' + (s % 60) + '초' : '');
    return Math.floor(s / 3600) + '시간 ' + Math.floor(s % 3600 / 60) + '분';
  }

  function openEditor(m) {
    if (!S.tl) return;
    editing = m ? Object.assign({}, m) : { id: 0, t0: S.rawT, t1: S.rawT + pageMs(), type: 'sz', side: '양측', note: '' };
    $('mtype').value = editing.type; $('mside').value = editing.side; $('mnote').value = editing.note;
    $('marked').hidden = false;
    showEdRange();
  }
  function showEdRange() {
    $('medrange').textContent = (editing.id ? '수정: ' : '새 표시: ') + fmtSpan(editing.t0, editing.t1) + ' (' + fmtLen(editing.t1 - editing.t0) + ')';
    drawCursor(); drawRaw();
  }
  function closeEditor() { editing = null; $('marked').hidden = true; drawCursor(); drawRaw(); }
  function saveEditor() {
    if (!editing) return;
    editing.type = $('mtype').value; editing.side = $('mside').value; editing.note = $('mnote').value.trim();
    const mf = fileAt(editing.t0) || fileAt(editing.t1 - 1) || S.files.find(f => f.endMs > editing.t0 && f.startMs < editing.t1);
    if (!mf) { $('medrange').textContent = '이 구간에는 기록이 없어 표시할 수 없습니다.'; return; }
    editing.file = mf.name;                                              // 같은 시각의 다른 장비 기록과 섞이지 않게 파일 이름을 함께 둔다
    if (editing.id) marks = marks.map(m => (m.id === editing.id ? editing : m));
    else { editing.id = Date.now(); marks.push(editing); }
    writeList(MARK_KEY, marks);
    closeEditor();
    renderMarks();
  }

  function renderMarks() {
    updatePreview();
    renderStats();
    const list = sesMarks();
    $('marklist').innerHTML = list.length ? list.map((m, i) => {
      const t = mtype(m.type);
      return '<div class="mark" data-id="' + m.id + '"><i style="background:' + t[2] + '"></i><div class="mtxt"><b>' + (i + 1) + '. ' + esc(t[1]) +
        '</b> · ' + esc(m.side) + ' · ' + fmtSpan(m.t0, m.t1) + ' (' + fmtLen(m.t1 - m.t0) + ')' + (m.note ? '<br>' + esc(m.note) : '') +
        '</div><button class="btn mini" data-act="edit" type="button">수정</button><button class="btn mini" data-act="del" type="button">삭제</button></div>';
    }).join('') : '<div class="mempty">아직 표시가 없습니다. 원본 뇌파에서 소견이 보이는 곳으로 가서 ‘✎ 표시’를 누르세요.</div>';
  }
  function onMarkClick(e) {
    const row = e.target.closest('.mark');
    if (!row) return;
    const m = marks.find(x => String(x.id) === row.dataset.id);
    if (!m) return;
    const act = e.target.dataset.act;
    if (act === 'del') {
      if (!confirm('이 표시를 지울까요?')) return;
      marks = marks.filter(x => x.id !== m.id);
      writeList(MARK_KEY, marks);
      if (editing && editing.id === m.id) closeEditor();
      renderMarks(); drawCursor(); drawRaw();
      return;
    }
    gotoRaw(m.t0);
    if (act === 'edit') openEditor(m);
    $('rawwrap').scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  /* DSA 위쪽 띠와 원본 뇌파 위 음영 */
  const SZ_COL = '#ff2bd6';                // 발작 표시 색: DSA의 빨강·주황과 헷갈리지 않는 자홍
  function drawMarksDSA(ctx, w, h) {
    const list = sesMarks().slice().sort((x, y) => x.t0 - y.t0);
    let szNo = list.filter(m => m.type === 'sz' && m.t1 < S.viewStart).length;   // 화면 왼쪽 밖의 발작까지 세어 번호를 잇는다
    if (editing) list.push(Object.assign({}, editing, { live: true }));
    if (S.pickLive) list.push({ t0: S.pickLive.t0, t1: S.pickLive.t1, type: 'sz', live: true, tint: true });
    for (const m of list) {
      const x0 = (m.t0 - S.viewStart) / S.viewSpan * w, x1 = (m.t1 - S.viewStart) / S.viewSpan * w;
      if (x1 < 0 || x0 > w) continue;
      const c = m.live ? '#ffffff' : mtype(m.type)[2];
      if (m.type === 'sz' && (!m.live || m.tint)) {                    // 발작은 DSA 전체 높이에 진한 자홍 띠와 굵은 테두리, 위에 번호
        const bw = Math.max(4, x1 - x0), bh = h - AXIS_H, col = m.live ? '#ffffff' : SZ_COL;
        ctx.globalAlpha = m.live ? 0.30 : 0.38; ctx.fillStyle = col;
        ctx.fillRect(x0, 0, bw, bh); ctx.globalAlpha = 1;
        ctx.lineWidth = 2; ctx.strokeStyle = '#ffffff'; ctx.strokeRect(x0 - 2, 1, bw + 4, bh - 2);
        ctx.strokeStyle = col; ctx.strokeRect(x0, 3, bw, bh - 6);
        if (!m.live) {
          szNo++;
          const lab = String(szNo), tw = Math.max(18, lab.length * 8 + 10), cx = Math.max(tw / 2, Math.min(w - tw / 2, x0 + bw / 2));
          ctx.fillStyle = SZ_COL; ctx.fillRect(cx - tw / 2, 0, tw, 17);
          ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1; ctx.strokeRect(cx - tw / 2 + 0.5, 0.5, tw - 1, 16);
          ctx.fillStyle = '#ffffff'; ctx.font = '700 12px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(lab, cx, 9);
        }
        ctx.fillStyle = col; ctx.fillRect(x0, bh - 9, bw, 9);
        continue;
      }
      ctx.fillStyle = c;
      ctx.fillRect(x0, h - AXIS_H - 7, Math.max(3, x1 - x0), 7);
      ctx.globalAlpha = 0.6; ctx.fillRect(Math.round(x0), 0, 1, h - AXIS_H); ctx.globalAlpha = 1;
    }
  }
  function drawMarksRaw(ctx, w, h) {
    const list = sesMarks().slice();
    if (editing) list.push(Object.assign({}, editing, { live: true }));
    ctx.font = '600 11px system-ui, sans-serif'; ctx.textBaseline = 'bottom'; ctx.textAlign = 'left';
    for (const m of list) {
      const x0 = (m.t0 - S.rawT) / pageMs() * w, x1 = (m.t1 - S.rawT) / pageMs() * w;
      if (x1 < 0 || x0 > w) continue;
      const t = mtype(m.type), c = m.live ? '#ffffff' : t[2];
      const a = Math.max(0, x0), b = Math.min(w, x1);
      ctx.globalAlpha = m.live ? 0.10 : 0.13; ctx.fillStyle = c; ctx.fillRect(a, 0, b - a, h); ctx.globalAlpha = 1;
      ctx.fillStyle = c; ctx.fillRect(a, h - 16, b - a, 2);
      if (x0 >= 0) ctx.fillRect(Math.round(x0), 0, 1, h);
      if (x1 <= w) ctx.fillRect(Math.round(x1) - 1, 0, 1, h);
      ctx.fillText(m.live ? '표시 중' : t[1], a + 4, h - 17);
    }
  }

  /* 기록 전체의 요약 숫자(참고용). 분석된 10초 칸만 쓴다 */
  /* 겹치는 파일은 한 번만 센 기록 길이(초) */
  function recSeconds(fl) {
    let tot = 0, end = -Infinity;
    for (const f of fl.slice().sort((a, b) => a.startMs - b.startMs)) {
      const a = Math.max(f.startMs, end);
      if (f.endMs > a) { tot += f.endMs - a; end = f.endMs; }
    }
    return tot / 1000;
  }
  function sessionStats() {
    const tl = S.tl, L = [], R = [];
    S.sides.forEach((s, i) => (s === 'L' ? L : R).push(i));
    const sefL = [], sefR = [], asym = [];
    let sr = 0, srN = 0, cl = 0, clN = 0;
    const av = (chs, k, b) => {
      let s = 0, n = 0;
      for (const c of chs) { const v = tl.met[c][k][b]; if (isFinite(v)) { s += v; n++; } }
      return n ? s / n : NaN;
    };
    for (let b = 0; b < tl.nBins; b++) {
      if (!(tl.cov[b] > 0)) continue;
      const a = av(L, 'sef', b), r = av(R, 'sef', b);
      if (isFinite(a)) sefL.push(a);
      if (isFinite(r)) sefR.push(r);
      const pl = av(L, 'total', b), pr = av(R, 'total', b);
      if (pl >= 0 && pr >= 0 && pl + pr > 0) asym.push((pr - pl) / (pr + pl) * 100);
      const wgt = tl.cov[b];                                               // 부분 구간은 채워진 만큼만 반영
      for (let c = 0; c < S.nCh; c++) {
        const v = tl.met[c].sr[b], q = tl.met[c].clip[b];
        if (isFinite(v)) { sr += v * wgt; srN += wgt; }
        if (isFinite(q)) { cl += q * wgt; clN += wgt; }
      }
    }
    const med = a => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
    return { sefL: med(sefL), sefR: med(sefR), asym: med(asym), sr: srN ? 100 * sr / srN : NaN, clip: clN ? 100 * cl / clN : NaN };
  }

  function buildReport() {
    const fl = S.files, tl = S.tl, st = sessionStats(), list = sesMarks();
    const rec = recSeconds(fl);
    const n1 = (v, u) => (isFinite(v) ? v.toFixed(1) + u : '계산 불가');
    const out = [];
    out.push('SedLine 전두부 뇌파 판독');
    out.push('기록: ' + fmtDate(fl[0].startMs) + ' ' + fmtTime(fl[0].startMs) + ' ~ ' + fmtDate(tl.tEnd) + ' ' + fmtTime(tl.tEnd) +
      ' (기록 ' + fmtDur(rec) + ', 파일 ' + fl.length + '개)');
    out.push('채널: ' + S.labels.join(', '));
    out.push('');
    out.push('[자동 계산 · 참고용]');
    out.push('- SEF95 중앙값: 왼쪽 ' + n1(st.sefL, ' Hz') + ', 오른쪽 ' + n1(st.sefR, ' Hz'));
    out.push('- 억제비(근사) 평균: ' + n1(st.sr, '%'));
    out.push('- 좌우 파워 비대칭 중앙값: ' + (isFinite(st.asym) ? (st.asym > 0 ? '+' : '') + st.asym.toFixed(0) + '% (양수 = 오른쪽이 큼)' : '계산 불가'));
    out.push('- 잘린 표본: ' + (isFinite(st.clip) ? st.clip.toFixed(2) + '%' : '계산 불가'));
    out.push('');
    out.push('[표시한 소견] ' + list.length + '건');
    list.forEach((m, i) => {
      out.push((i + 1) + '. ' + fmtSpan(m.t0, m.t1) + ' (' + fmtLen(m.t1 - m.t0) + ') ' + mtype(m.type)[1] + ' · ' + m.side + (m.note ? ' — ' + m.note : ''));
    });
    if (!list.length) out.push('없음');
    const sl = statReportLines();
    if (sl.length) {
      out.push('');
      out.push('[발작 통계 · ‘발작 의심’ 표시 기준, 기록된 시간으로 나눔]');
      sl.forEach(l => out.push(l));
    }
    out.push('');
    out.push('[종합 소견]');
    out.push($('reptext').value.trim() || '(작성하지 않음)');
    out.push('');
    out.push('※ 전두부 4채널(Fp1, Fp2, F7, F8) 화면 표시 신호를 본 것으로, 정식 뇌파 판독을 대신하지 않습니다. 시각은 장비 시계 기준입니다.');
    out.push('작성: ' + fmtDate(Date.now()) + ' ' + fmtTime(Date.now()) + ' · SedLine EEG 뷰어 ' + VERSION);
    return out.join('\n');
  }

  async function copyReport() {
    if (!S.tl) return;
    const text = buildReport();
    try { await navigator.clipboard.writeText(text); repMsg('판독문을 복사했습니다. 붙여 넣어 쓰세요.'); }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      ta.remove();
      repMsg(ok ? '판독문을 복사했습니다. 붙여 넣어 쓰세요.' : '복사하지 못했습니다. ‘파일로 저장’을 써 주세요.');
    }
  }
  function saveReportFile() {
    if (!S.tl) return;
    const d = new Date(S.files[0].startMs);
    const name = '판독_' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + '.txt';
    const url = URL.createObjectURL(new Blob(['﻿' + buildReport()], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    repMsg('‘' + name + '’ 파일로 저장했습니다(내려받기 폴더).');
  }
  function storeReportText() {
    if (!S.tl) return;
    const text = $('reptext').value;
    let r = sesReport();
    if (!r) { if (!text.trim()) return; r = { t0: S.tl.t0, t1: S.tl.tEnd, text: '', files: [] }; reports.push(r); }
    r.t0 = Math.min(r.t0, S.tl.t0); r.t1 = Math.max(r.t1, S.tl.tEnd);
    r.text = text; r.updated = Date.now();
    r.files = Array.from(new Set((r.files || []).concat(S.files.map(f => f.name)))).slice(-400);
    writeList(REPORT_KEY, reports);
  }
  /* 판독문 미리보기: ‘판독’을 누르면 복사될 글을 그 자리에서 보여 준다 */
  function updatePreview() {
    const el = $('repprev');
    if (el.hidden) return;
    el.textContent = S.tl ? buildReport() : '기록을 먼저 열어 주세요.';
  }
  function togglePreview(open) {
    const el = $('repprev');
    const on = open === undefined ? el.hidden : open;
    if (on) storeReportText();
    el.hidden = !on;
    $('repview').textContent = on ? '판독 ▾ 판독문 접기' : '판독 ▸ 판독문 보기';
    $('repview').setAttribute('aria-expanded', on ? 'true' : 'false');
    updatePreview();
  }
  function refreshReading() {
    editing = null; $('marked').hidden = true;
    repMsg('');
    const r = sesReport();
    $('reptext').value = r ? r.text : '';
    renderMarks();
    updatePreview();
  }
  function bindReading() {
    marks = readList(MARK_KEY).filter(m => m && isFinite(m.t0) && isFinite(m.t1));
    reports = readList(REPORT_KEY).filter(r => r && isFinite(r.t0) && isFinite(r.t1));
    $('mtype').innerHTML = MARK_TYPES.map(t => '<option value="' + t[0] + '">' + t[1] + '</option>').join('');
    $('markadd').addEventListener('click', () => openEditor(null));
    $('mstart').addEventListener('click', () => {
      if (!editing) return;
      editing.t0 = S.rawT;
      if (editing.t1 <= editing.t0) editing.t1 = editing.t0 + pageMs();
      showEdRange();
    });
    $('mend').addEventListener('click', () => {
      if (!editing) return;
      const e = S.rawT + pageMs();
      if (e <= editing.t0) { repMsg(''); $('medrange').textContent = '끝이 시작보다 앞입니다. 시작보다 뒤 화면으로 가서 누르세요.'; return; }
      editing.t1 = e;
      showEdRange();
    });
    $('msave').addEventListener('click', saveEditor);
    $('mcancel').addEventListener('click', closeEditor);
    $('marklist').addEventListener('click', onMarkClick);
    $('reptext').addEventListener('input', () => { clearTimeout(repTimer); repTimer = setTimeout(() => { storeReportText(); updatePreview(); }, 600); });
    $('reptext').addEventListener('change', storeReportText);
    $('repview').addEventListener('click', () => togglePreview());
    $('gorep').addEventListener('click', () => { togglePreview(true); $('readsec').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
    $('repcopy').addEventListener('click', () => { storeReportText(); copyReport(); });
    $('repsave').addEventListener('click', () => { storeReportText(); saveReportFile(); });
  }

  /* ---------- 자동 후보: 10초 칸 지표에 단순한 규칙을 적용해 "확인할 곳"을 찾는다(진단 아님) ---------- */
  const AUTO_KINDS = {
    surge: { name: '파워 급증', color: '#ff5252', mark: 'sz' },
    asym: { name: '좌우 비대칭', color: '#ffd54f', mark: 'etc' },
    bs: { name: '버스트 억제 의심', color: '#4fc3f7', mark: 'bs' },
    sup: { name: '억제·저진폭', color: '#90a4ae', mark: 'sup' },
    art: { name: '잡음·신호 불량', color: '#a1887f', mark: 'art' }
  };
  // 민감도: 파워 상승(dB), 비대칭(%), 급증 최소 칸 수
  const AUTO_LEVELS = { hi: { db: 4.5, asym: 40, minSurge: 2 }, mid: { db: 6, asym: 50, minSurge: 2 }, lo: { db: 9, asym: 65, minSurge: 3 } };
  const EDGE_SHOW = 0.06, EDGE_GO = 0.22;   // DSA를 끝 너머로 끈 양(화면 너비 대비): 안내 표시 / 이웃 기록으로 이동
  const AUTO_CLIP = 0.2;            // 한 채널이라도 표본의 20% 이상 잘린 칸은 잡음으로 본다
  const AUTO_BASE_BINS = 180;       // 기준선: 직전 30분의 중앙값
  let cands = [];
  const autoOff = new Set();        // 목록에서 꺼 둔 종류

  /* 참인 칸이 minLen개 이상 모인 구간 [b0, b1). maxGap칸 이하의 끊김은 잇되, 길이는 참인 칸만 센다 */
  function findRuns(flag, minLen, maxGap) {
    const runs = [];
    let s = -1, last = -1, cnt = 0;
    for (let b = 0; b <= flag.length; b++) {
      const on = b < flag.length && flag[b] === 1;
      if (on) { if (s < 0) { s = b; cnt = 0; } last = b; cnt++; }
      else if (s >= 0 && (b === flag.length || b - last > maxGap)) {
        if (cnt >= minLen) runs.push([s, last + 1]);
        s = -1;
      }
    }
    return runs;
  }

  function detectCandidates(levelKey) {
    const tl = S.tl, lv = AUTO_LEVELS[levelKey] || AUTO_LEVELS.mid, n = tl.nBins;
    const L = [], R = [];
    S.sides.forEach((s, i) => (s === 'L' ? L : R).push(i));
    const ok = new Uint8Array(n);                         // 절반 이상 채워지고 잘림 비율을 아는 칸만 쓴다
    const pL = new Float64Array(n).fill(NaN), pR = new Float64Array(n).fill(NaN);
    const srL = new Float32Array(n).fill(NaN), srR = new Float32Array(n).fill(NaN), clip = new Float32Array(n);
    const mean = (chs, k, b) => { let s = 0, m = 0; for (const c of chs) { const v = tl.met[c][k][b]; if (isFinite(v)) { s += v; m++; } } return m ? s / m : NaN; };
    for (let b = 0; b < n; b++) {
      if (!(tl.cov[b] >= 0.5)) continue;
      let c = 0, known = false;
      for (let k = 0; k < S.nCh; k++) { const q = tl.met[k].clip[b]; if (isFinite(q)) { known = true; if (q > c) c = q; } }
      if (!known) continue;
      ok[b] = 1; clip[b] = c;
      pL[b] = mean(L, 'total', b); pR[b] = mean(R, 'total', b);
      srL[b] = mean(L, 'sr', b); srR[b] = mean(R, 'sr', b);
    }
    const clean = b => ok[b] === 1 && clip[b] < AUTO_CLIP;
    const tOf = b => tl.t0 + b * BIN_MS;
    const out = [];
    const push = (kind, r, side, detail, score) => out.push({ kind: kind, t0: tOf(r[0]), t1: Math.min(tl.tEnd, tOf(r[1])), side: side, detail: detail, score: score });

    // 1) 파워 급증: 직전 30분(시간 기준) 중앙값보다 lv.db 이상 높은 상태가 이어짐. 쪽별로 찾은 뒤 겹치면 합친다.
    //    잘린 칸도 포함한다: 진폭이 큰 발작은 이 장비에서 잘려 저장되기 때문.
    //    직전 30분에 쓸 칸이 3분어치(18칸)보다 적으면(기록의 처음, 긴 공백 직후) 그 쪽 기록 전체의 중앙값을 기준으로 쓴다.
    const rise = { L: new Float32Array(n).fill(NaN), R: new Float32Array(n).fill(NaN) };
    const inS = { L: new Uint8Array(n), R: new Uint8Array(n) };
    for (const side of ['L', 'R']) {
      const p = side === 'L' ? pL : pR, db = new Float32Array(n).fill(NaN), all = [];
      for (let b = 0; b < n; b++) if (ok[b] && p[b] > 0) { db[b] = 10 * Math.log10(p[b]); all.push(db[b]); }
      if (all.length < 6) continue;
      const gmed = median(all);
      const f = new Uint8Array(n);
      let win = [];                                     // 직전 30분 안의 [칸 번호, dB]
      for (let b = 0; b < n; b++) {
        if (isNaN(db[b])) continue;
        while (win.length && win[0][0] < b - AUTO_BASE_BINS) win.shift();
        const base = win.length >= 18 ? median(win.map(w => w[1])) : gmed;
        rise[side][b] = db[b] - base;
        if (rise[side][b] >= lv.db) f[b] = 1;
        win.push([b, db[b]]);
      }
      for (const r of findRuns(f, lv.minSurge, 1)) for (let b = r[0]; b < r[1]; b++) inS[side][b] = 1;
    }
    const inSurge = new Uint8Array(n);
    for (let b = 0; b < n; b++) inSurge[b] = inS.L[b] | inS.R[b];
    for (const r of findRuns(inSurge, 1, 1)) {
      let nl = 0, nr = 0, mx = 0, cmx = 0;
      for (let b = r[0]; b < r[1]; b++) {
        nl += inS.L[b]; nr += inS.R[b];
        if (inS.L[b] && rise.L[b] > mx) mx = rise.L[b];
        if (inS.R[b] && rise.R[b] > mx) mx = rise.R[b];
        if (clip[b] > cmx) cmx = clip[b];
      }
      const side = nl && nr ? '양측' : nl ? '왼쪽' : '오른쪽';
      const pf = peakFreq(side === '왼쪽' ? L : side === '오른쪽' ? R : L.concat(R), r[0], r[1], inSurge);
      push('surge', r, side, '기준보다 +' + mx.toFixed(0) + ' dB' + (pf ? ', 주 주파수 약 ' + pf.toFixed(1) + ' Hz' : '') +
        (cmx >= AUTO_CLIP ? ', 잘림 최대 ' + Math.round(cmx * 100) + '%(큰 진폭 또는 잡음)' : ''), mx * Math.sqrt(r[1] - r[0]));
    }

    // 잡음·신호 불량: 잘림이 많은 칸 가운데 파워 급증 후보에 들지 않은 곳
    const fArt = new Uint8Array(n);
    for (let b = 0; b < n; b++) if (ok[b] && clip[b] >= AUTO_CLIP && !inSurge[b]) fArt[b] = 1;
    for (const r of findRuns(fArt, 1, 6)) {
      let mx = 0; for (let b = r[0]; b < r[1]; b++) if (clip[b] > mx) mx = clip[b];
      push('art', r, '불명', '잘린 표본 최대 ' + Math.round(mx * 100) + '%', mx);
    }

    // 2) 좌우 비대칭: 같은 방향으로 1분 이상(잘림이 많은 칸은 뺀다)
    for (const sign of [1, -1]) {
      const f = new Uint8Array(n), a = new Float32Array(n);
      for (let b = 0; b < n; b++) {
        if (!clean(b) || !(pL[b] >= 0) || !(pR[b] >= 0) || !(pL[b] + pR[b] > 0)) continue;
        a[b] = (pR[b] - pL[b]) / (pR[b] + pL[b]) * 100;
        if (a[b] * sign >= lv.asym) f[b] = 1;
      }
      for (const r of findRuns(f, 6, 1)) {
        const v = []; for (let b = r[0]; b < r[1]; b++) if (f[b]) v.push(a[b]);
        const m = median(v);
        push('asym', r, sign > 0 ? '왼쪽' : '오른쪽', (sign > 0 ? '왼쪽' : '오른쪽') + ' 파워가 낮음(비대칭 ' + (m > 0 ? '+' : '') + m.toFixed(0) + '%)', Math.abs(m) * Math.sqrt(r[1] - r[0]) / 10);
      }
    }

    // 3) 억제·버스트 억제: 쪽별 억제비의 1분 이동 중앙값이 어느 한쪽이라도 20% 이상인 상태가 2분 이상.
    //    두 쪽 모두 구간 평균 20% 이상이면 '양측'. 해당 쪽 평균이 90% 이상이면 '억제·저진폭', 아니면 '버스트 억제 의심'
    const smooth = src => {
      const o = new Float32Array(n).fill(NaN);
      for (let b = 0; b < n; b++) {
        if (!clean(b) || isNaN(src[b])) continue;
        const w = [];
        for (let k = Math.max(0, b - 3); k <= Math.min(n - 1, b + 3); k++) if (clean(k) && !isNaN(src[k])) w.push(src[k]);
        o[b] = median(w);
      }
      return o;
    };
    const sL = smooth(srL), sR = smooth(srR), fSr = new Uint8Array(n);
    for (let b = 0; b < n; b++) if (sL[b] >= 0.2 || sR[b] >= 0.2) fSr[b] = 1;
    const avgOf = (src, r) => { let s = 0, m = 0; for (let b = r[0]; b < r[1]; b++) if (fSr[b] && !isNaN(src[b])) { s += src[b]; m++; } return m ? s / m : NaN; };
    const pct = v => (isNaN(v) ? '자료 없음' : Math.round(100 * v) + '%');
    for (const r of findRuns(fSr, 12, 6)) {
      const aL = avgOf(srL, r), aR = avgOf(srR, r);
      const inL = aL >= 0.2, inR = aR >= 0.2;
      if (!inL && !inR) continue;
      const side = inL && inR ? '양측' : inL ? '왼쪽' : '오른쪽';
      const lvl = inL && inR ? (aL + aR) / 2 : inL ? aL : aR;
      push(lvl >= 0.9 ? 'sup' : 'bs', r, side, '억제비 평균 왼쪽 ' + pct(aL) + ', 오른쪽 ' + pct(aR), (r[1] - r[0]) / 60);
    }
    out.sort((x, y) => x.t0 - y.t0);
    return out;
  }
  function median(a) {
    if (!a.length) return NaN;
    const s = Float64Array.from(a).sort(), k = s.length;
    return k % 2 ? s[(k - 1) / 2] : (s[k / 2 - 1] + s[k / 2]) / 2;
  }
  /* 후보에 든 칸(mask)의 평균 스펙트럼(1~30 Hz)에서 1/f 기울기를 덜어 낸 뒤 가장 두드러진 주파수 */
  function peakFreq(chs, b0, b1, mask) {
    const tl = S.tl, g0 = Math.round(1 / DSP.GRID.df), g1 = Math.min(NF - 1, Math.round(30 / DSP.GRID.df));
    let best = 0, bestV = -1;
    for (let g = g0; g <= g1; g++) {
      let s = 0, m = 0;
      for (const c of chs) for (let b = b0; b < b1; b++) { if (mask && !mask[b]) continue; const v = tl.spec[c][b * NF + g]; if (v) { s += POW[v]; m++; } }
      if (!m) continue;
      const v = s / m * (g * DSP.GRID.df);
      if (v > bestV) { bestV = v; best = g * DSP.GRID.df; }
    }
    return best;
  }

  function runAuto() {
    if (!S.tl) return;
    cands = detectCandidates($('autolv').value);
    renderAuto();
    drawCursor();
  }
  const candOn = c => !autoOff.has(c.kind) && (!$('autonew').checked || !isFinite(S.newFrom) || c.t1 > S.newFrom);
  function shownCands() { return $('autoshow').checked ? cands.filter(candOn) : []; }
  function renderAuto() {
    const cnt = {};
    for (const c of cands) cnt[c.kind] = (cnt[c.kind] || 0) + 1;
    $('autochips').innerHTML = Object.keys(AUTO_KINDS).map(k =>
      '<button type="button" class="chip' + (autoOff.has(k) ? ' off' : '') + '" data-kind="' + k + '"><i style="background:' + AUTO_KINDS[k].color + '"></i>' +
      AUTO_KINDS[k].name + ' ' + (cnt[k] || 0) + '</button>').join('');
    const list = cands.filter(candOn);
    if ($('autosort').value === 'score') list.sort((x, y) => (x.kind === y.kind ? y.score - x.score : Object.keys(AUTO_KINDS).indexOf(x.kind) - Object.keys(AUTO_KINDS).indexOf(y.kind)));
    const MAXROWS = 200;
    $('autolist').innerHTML = (list.length ? list.slice(0, MAXROWS).map(c => {
      const i = cands.indexOf(c), k = AUTO_KINDS[c.kind];
      return '<div class="mark" data-i="' + i + '"><i style="background:' + k.color + '"></i><div class="mtxt"><b>' + k.name + '</b> · ' + esc(c.side) +
        ' · ' + fmtSpan(c.t0, c.t1) + ' (' + fmtLen(c.t1 - c.t0) + ')<br>' + esc(c.detail) + '</div><button class="btn mini" data-act="mark" type="button">표시로</button></div>';
    }).join('') : '<div class="mempty">이 기준에 걸린 곳이 없습니다.</div>') +
      (list.length > MAXROWS ? '<div class="mempty">후보가 많아 앞의 ' + MAXROWS + '개만 보여 줍니다. 민감도를 ‘엄격’으로 바꾸거나 종류를 꺼 보세요.</div>' : '');
    $('autosum').textContent = '후보 ' + list.length + '건';
  }
  function onAutoClick(e) {
    const row = e.target.closest('.mark');
    if (!row) return;
    const c = cands[Number(row.dataset.i)];
    if (!c) return;
    gotoRaw(Math.max(S.tl.t0, c.t0 - pageMs() / 4));          // 시작 직전부터 보이게
    if (e.target.dataset.act === 'mark') {
      openEditor({ id: 0, t0: c.t0, t1: c.t1, type: AUTO_KINDS[c.kind].mark, side: c.side, note: '자동 후보(' + AUTO_KINDS[c.kind].name + '): ' + c.detail });
    }
    $('rawwrap').scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  /* DSA 위쪽 가장자리에 후보를 얇은 띠로 */
  function drawAutoDSA(ctx, w) {
    for (const c of shownCands()) {
      const x0 = (c.t0 - S.viewStart) / S.viewSpan * w, x1 = (c.t1 - S.viewStart) / S.viewSpan * w;
      if (x1 < 0 || x0 > w) continue;
      ctx.fillStyle = AUTO_KINDS[c.kind].color;
      ctx.fillRect(x0, c.kind === 'surge' || c.kind === 'asym' ? 0 : 5, Math.max(2, x1 - x0), 4);
    }
  }
  function bindAuto() {
    $('autolv').addEventListener('change', () => { savePrefs(); runAuto(); });
    $('autoshow').addEventListener('change', () => { savePrefs(); drawCursor(); });
    $('autosort').addEventListener('change', () => { savePrefs(); renderAuto(); });
    $('autonew').addEventListener('change', () => { renderAuto(); drawCursor(); });
    $('autochips').addEventListener('click', e => {
      const b = e.target.closest('.chip');
      if (!b) return;
      const k = b.dataset.kind;
      if (autoOff.has(k)) autoOff.delete(k); else autoOff.add(k);
      renderAuto(); drawCursor();
    });
    $('autolist').addEventListener('click', onAutoClick);
  }

  /* ---------- 발작 통계 ----------
     발작 = ‘발작 의심’ 표시(확인한 것) 또는 자동 후보의 파워 급증(미확인). 겹치는 것은 하나로 합친다.
     분모는 실제로 기록된 시간. 이 기기에서 연 적이 있는 파일의 시간 범위를 적어 두고(covLog) 그것으로 계산한다 */
  const COV_KEY = 'sedline-eeg-covlog', AUTOLOG_KEY = 'sedline-eeg-autolog';
  const COV_JOIN_MS = 5000;               // 파일 사이가 이보다 짧게 비면 이어진 기록으로 본다
  const STAT_MIN_REC_MS = 10 * 60000;     // 기록이 이보다 짧은 구간은 시간당 횟수를 내지 않는다
  let covLog = [], autoLog = [], demoAuto = [];     // 각 항목: [시작, 끝, 파일 이름]
  function logCoverage(files) {
    if (S.origin === 'demo') return;
    const idx = new Map(covLog.map((c, i) => [c[2] + '|' + c[0], i]));
    let ch = false;
    for (const f of files) {
      const k = f.name + '|' + f.startMs, i = idx.get(k);
      if (i === undefined) { covLog.push([f.startMs, f.endMs, f.name]); idx.set(k, covLog.length - 1); ch = true; }
      else if (covLog[i][1] !== f.endMs) { covLog[i][1] = f.endMs; ch = true; }
    }
    if (!ch) return;
    covLog.sort((a, b) => a[0] - b[0]);
    if (covLog.length > 4000) covLog = covLog.slice(-4000);
    writeList(COV_KEY, covLog);
  }
  /* 지금 연 기록의 자동 후보(보통 기준의 파워 급증)를 적어 둔다. 같은 파일의 예전 결과는 바꿔 넣는다 */
  function logAuto() {
    if (!S.tl) return;
    const sur = [];                                         // 파일마다 그 파일에 걸친 조각으로 나눠 적는다: [시작, 끝, 파일 이름, 파일 시작]
    for (const c of detectCandidates('mid')) {
      if (c.kind !== 'surge') continue;
      for (const f of S.files) {
        const a = Math.max(c.t0, f.startMs), b = Math.min(c.t1, f.endMs);
        if (b > a) sur.push([a, b, f.name, f.startMs]);
      }
    }
    if (S.origin === 'demo') { demoAuto = sur; renderStats(); return; }
    const cur = new Set(S.files.map(f => f.name + '|' + f.startMs));
    const kept = new Set(covLog.map(c => c[2] + '|' + c[0]));   // 기록 시간(분모)이 남아 있는 파일의 후보만 둔다
    autoLog = autoLog.filter(a => !cur.has(a[2] + '|' + a[3]) && kept.has(a[2] + '|' + a[3])).concat(sur).sort((a, b) => a[0] - b[0]);
    writeList(AUTOLOG_KEY, autoLog);
    renderStats();
  }
  /* 구간 목록을 시작 순으로 놓고 겹치는 것(join 이하로 떨어진 것 포함)을 합친다 */
  function mergeIv(list, join) {
    const a = list.filter(v => v[1] > v[0]).map(v => [v[0], v[1]]).sort((x, y) => x[0] - y[0]), out = [];
    for (const v of a) {
      const last = out[out.length - 1];
      if (last && v[0] <= last[1] + (join || 0)) last[1] = Math.max(last[1], v[1]);
      else out.push(v);
    }
    return out;
  }
  function ivOverlap(iv, a, b) {
    let s = 0;
    for (const v of iv) { if (v[0] >= b) break; const o = Math.min(b, v[1]) - Math.max(a, v[0]); if (o > 0) s += o; }
    return s;
  }
  /* 통계에 쓸 기록 범위와 발작 목록. src: 'mark'(확인한 표시) 또는 'auto'(자동 후보) */
  function statData(src) {
    const demo = S.origin === 'demo';
    const covSrc = demo ? S.files.map(f => [f.startMs, f.endMs, f.name]) : covLog;
    const names = new Set(covSrc.map(c => c[2])), keys = new Set(covSrc.map(c => c[2] + '|' + c[0]));
    const cov = mergeIv(covSrc, 0), covJ = mergeIv(covSrc, COV_JOIN_MS);
    const raw = src === 'auto'
      ? (demo ? demoAuto : autoLog).filter(a => keys.has(a[2] + '|' + a[3]))
      : marks.filter(m => m.type === 'sz' && m.file && names.has(m.file)).map(m => [m.t0, m.t1]);
    // 기록된 시간 안으로 잘라 낸다(기록 밖으로 나간 부분은 세지 않는다)
    const ev = [];
    for (const e of mergeIv(raw, src === 'auto' ? 1500 : 0)) {      // 자동 후보는 파일 경계에서 나뉜 조각을 다시 잇는다
      let t0 = NaN, t1 = NaN;
      for (const v of covJ) {
        const a = Math.max(e[0], v[0]), b = Math.min(e[1], v[1]);
        if (b > a) { if (isNaN(t0)) t0 = a; t1 = b; }
      }
      if (!isNaN(t0)) ev.push([t0, t1]);
    }
    return { cov: cov, covJ: covJ, ev: mergeIv(ev, 0) };
  }
  const startOfDay = (ms, add) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + (add || 0)).getTime(); };
  function statBins(unit, cov, day) {
    const bins = [];
    if (!cov.length) return bins;
    const first = cov[0][0], last = cov[cov.length - 1][1];
    if (unit === 'hour') {
      const d = new Date(day);
      for (let h = 0; h < 24; h++) {
        bins.push({ a: new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime(), b: new Date(d.getFullYear(), d.getMonth(), d.getDate(), h + 1).getTime(), label: h + '시' });
      }
    } else if (unit === 'week') {                          // 월요일에 시작하는 주
      let a = startOfDay(first, -((new Date(first).getDay() + 6) % 7));
      while (a < last) { const b = startOfDay(a, 7); bins.push({ a: a, b: b, label: md(a) + '~' + md(startOfDay(b, -1)) }); a = b; }
    } else {
      let a = startOfDay(first, 0);
      while (a < last) { const b = startOfDay(a, 1); bins.push({ a: a, b: b, label: md(a) + '(' + DOW[new Date(a).getDay()] + ')' }); a = b; }
    }
    return bins;
  }
  function statRow(label, rec, durs, szMs, isi, a) {
    const n = durs.length, sum = durs.reduce((s, v) => s + v, 0);
    return { label: label, a: a, rec: rec, n: n, rate: rec >= STAT_MIN_REC_MS ? n / (rec / 3600000) : NaN,
      mean: n ? sum / n : NaN, med: n ? median(durs) : NaN, max: n ? Math.max.apply(null, durs) : NaN,
      szMs: szMs, burden: rec > 0 ? 100 * szMs / rec : NaN, isi: isi.length ? median(isi) : NaN, nIsi: isi.length,
      durs: durs, isiAll: isi };
  }
  /* 구간별 통계. 횟수는 발작이 시작된 구간에 넣고, 발작 시간(부담)은 구간에 걸친 만큼 나눠 넣는다 */
  function computeStats(src, unit, day) {
    const d = statData(src), bins = statBins(unit, d.cov, day), rows = [];
    for (const bn of bins) {
      const rec = ivOverlap(d.cov, bn.a, bn.b);
      if (rec <= 0) continue;
      const durs = [], isi = [];
      let szMs = 0;
      d.ev.forEach((e, i) => {
        const a = Math.max(e[0], bn.a), b = Math.min(e[1], bn.b);
        if (b > a) szMs += ivOverlap(d.cov, a, b);
        if (e[0] < bn.a || e[0] >= bn.b) return;
        durs.push(ivOverlap(d.cov, e[0], e[1]));            // 기록이 끊긴 사이는 지속시간에 넣지 않는다
        if (i > 0) {                                        // 앞 발작이 끝난 뒤 이 발작이 시작될 때까지. 그 사이 기록이 끊겼으면 뺀다
          const gap = e[0] - d.ev[i - 1][1];
          if (gap > 0 && ivOverlap(d.covJ, d.ev[i - 1][1], e[0]) >= gap - 1000) isi.push(gap);
        }
      });
      rows.push(statRow(bn.label, rec, durs, Math.min(szMs, rec), isi, bn.a));
    }
    const all = statRow('합계', rows.reduce((s, r) => s + r.rec, 0), [].concat.apply([], rows.map(r => r.durs)),
      rows.reduce((s, r) => s + r.szMs, 0), [].concat.apply([], rows.map(r => r.isiAll)));
    return { rows: rows, total: all, nEv: d.ev.length, days: d.cov.length ? statBins('day', d.cov).filter(b => ivOverlap(d.cov, b.a, b.b) > 0) : [] };
  }
  const fmtRec = ms => (ms >= 3600000 ? (ms / 3600000).toFixed(1) + '시간' : Math.round(ms / 60000) + '분');
  const fmtNum = (v, k) => (isFinite(v) ? v.toFixed(k) : '–');
  const fmtLenOr = v => (isFinite(v) ? fmtLen(v) : '–');
  const STAT_HEAD = ['구간', '기록', '횟수', '시간당', '평균 지속', '중앙 지속', '최장', '부담', '간격(중앙)'];
  const statCells = r => [r.label, fmtRec(r.rec), String(r.n), fmtNum(r.rate, 2), fmtLenOr(r.mean), fmtLenOr(r.med), fmtLenOr(r.max),
    isFinite(r.burden) ? r.burden.toFixed(r.burden < 10 ? 2 : 1) + '%' : '–', fmtLenOr(r.isi)];
  let statLast = null;
  function renderStats() {
    const box = $('statbox');
    if (!box || !box.open) return;
    const src = $('statsrc').value, unit = $('statunit').value;
    // 시간대별일 때 고를 날짜 목록
    const base = computeStats(src, 'day');
    const sel = $('statday'), prev = sel.value;
    sel.innerHTML = base.days.map(b => '<option value="' + b.a + '">' + esc(b.label) + '</option>').join('');
    const cur = S.tl ? String(startOfDay(S.rawT, 0)) : '';
    sel.value = base.days.some(b => String(b.a) === prev) ? prev : base.days.some(b => String(b.a) === cur) ? cur : (base.days.length ? String(base.days[base.days.length - 1].a) : '');
    sel.hidden = unit !== 'hour';
    const day = Number(sel.value) || 0;
    const st = unit === 'day' ? base : computeStats(src, unit, day);
    const other = computeStats(src === 'auto' ? 'mark' : 'auto', unit, day);
    statLast = { st: st, src: src, unit: unit };
    if (!st.rows.length) {
      $('stattab').innerHTML = '<div class="mempty">아직 계산할 기록이 없습니다. 기록을 열면 그 시간 범위가 쌓입니다.</div>';
      drawStatChart([], [], src); return;
    }
    const tr = (r, cls) => '<tr' + (cls ? ' class="' + cls + '"' : '') + '>' + statCells(r).map((c, i) => '<td' + (i ? '' : ' class="l"') + '>' + esc(c) + '</td>').join('') + '</tr>';
    $('stattab').innerHTML = '<table class="stat"><thead><tr>' + STAT_HEAD.map((h, i) => '<th' + (i ? '' : ' class="l"') + '>' + h + '</th>').join('') + '</tr></thead><tbody>' +
      st.rows.map(r => tr(r)).join('') + tr(st.total, 'sum') + '</tbody></table>';
    // 그림은 두 기준을 나란히: 확인한 표시와 자동 후보
    const byLabel = new Map(other.rows.map(r => [r.a, r]));
    const mk = src === 'mark' ? st.rows : st.rows.map(r => byLabel.get(r.a) || null);
    const au = src === 'auto' ? st.rows : st.rows.map(r => byLabel.get(r.a) || null);
    drawStatChart(st.rows.map(r => r.label), [mk, au], src);
  }
  function drawStatChart(labels, series, src) {
    const f = fit($('statcv')), ctx = f.ctx, w = f.w, h = f.h;
    ctx.clearRect(0, 0, w, h);
    if (!labels.length) return;
    const padL = 34, padB = 18, padT = 16, n = labels.length;
    const val = r => (r && isFinite(r.rate) ? r.rate : NaN);
    let vmax = 0;
    for (const s of series) for (const r of s) if (isFinite(val(r))) vmax = Math.max(vmax, val(r));
    vmax = vmax > 0 ? vmax * 1.15 : 1;
    ctx.font = '11px system-ui, sans-serif'; ctx.textBaseline = 'middle';
    ctx.strokeStyle = '#2a3644'; ctx.fillStyle = '#93a1b1'; ctx.lineWidth = 1;
    for (let k = 0; k <= 2; k++) {
      const y = padT + (h - padT - padB) * (1 - k / 2);
      ctx.beginPath(); ctx.moveTo(padL, Math.round(y) + 0.5); ctx.lineTo(w, Math.round(y) + 0.5); ctx.stroke();
      ctx.textAlign = 'right'; ctx.fillText((vmax * k / 2).toFixed(vmax < 3 ? 1 : 0), padL - 4, y);
    }
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillStyle = '#ff5252'; ctx.fillRect(padL, 2, 9, 9); ctx.fillStyle = '#93a1b1'; ctx.fillText('확인한 표시', padL + 13, 1);
    ctx.fillStyle = '#90a4ae'; ctx.fillRect(padL + 84, 2, 9, 9); ctx.fillStyle = '#93a1b1'; ctx.fillText('자동 후보(미확인) · 시간당 횟수', padL + 97, 1);
    const gw = (w - padL) / n, bw = Math.max(2, Math.min(18, gw * 0.36));
    const every = Math.max(1, Math.ceil(n * 44 / (w - padL)));
    for (let i = 0; i < n; i++) {
      const cx = padL + gw * (i + 0.5);
      [['#ff5252', -bw], ['#90a4ae', 0]].forEach((c, k) => {
        const v = val(series[k][i]);
        if (!isFinite(v)) return;
        const bh = (h - padT - padB) * v / vmax;
        ctx.fillStyle = c[0];
        ctx.fillRect(cx + c[1], h - padB - bh, bw, Math.max(v > 0 ? 1 : 0, bh));
      });
      if (i % every === 0) { ctx.fillStyle = '#93a1b1'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.fillText(labels[i].replace(/\(.\)$/, ''), cx, h - 2); }
    }
  }
  const STAT_SRC = { mark: '확인한 표시(‘발작 의심’)', auto: '자동 후보(보통 기준의 파워 급증, 미확인)' };
  const STAT_UNIT = { day: '일별', week: '주별(월~일)', hour: '시간대별' };
  function statText() {
    if (!statLast || !statLast.st.rows.length) return '';
    const s = statLast, out = [];
    out.push('SedLine 발작 통계 · ' + STAT_UNIT[s.unit] + (s.unit === 'hour' ? ' ' + md(Number($('statday').value)) : '') + ' · 기준: ' + STAT_SRC[s.src]);
    out.push(STAT_HEAD.join('\t'));
    for (const r of s.st.rows.concat([s.st.total])) out.push(statCells(r).join('\t'));
    out.push('※ 시간당 횟수와 부담은 실제로 기록된 시간으로 나눈 값입니다. 전두부 4채널 기준이며 정식 뇌파 판독을 대신하지 않습니다.');
    return out.join('\n');
  }
  /* 판독문에 넣는 줄: 지금 연 기록에 걸친 날의 확인한 발작 */
  function statReportLines() {
    if (!S.tl) return [];
    const st = computeStats('mark', 'day');
    const days = statBins('day', [[S.tl.t0, S.tl.tEnd]]).map(b => b.a);
    return st.rows.filter(r => days.indexOf(r.a) >= 0 && (r.n > 0 || r.szMs > 0)).map(r =>
      '- ' + r.label + ': 기록 ' + fmtRec(r.rec) + ', 발작 ' + r.n + '회(시간당 ' + fmtNum(r.rate, 2) + '회), 평균 ' + fmtLenOr(r.mean) + ', 최장 ' + fmtLenOr(r.max) +
      ', 부담 ' + (isFinite(r.burden) ? r.burden.toFixed(2) + '%' : '–'));
  }
  function bindStats() {
    covLog = readList(COV_KEY).filter(c => Array.isArray(c) && isFinite(c[0]) && isFinite(c[1]) && c[1] > c[0] && typeof c[2] === 'string');
    autoLog = readList(AUTOLOG_KEY).filter(c => Array.isArray(c) && isFinite(c[0]) && isFinite(c[1]) && c[1] > c[0] && typeof c[2] === 'string' && isFinite(c[3]));
    $('statbox').addEventListener('toggle', renderStats);
    ['statsrc', 'statunit', 'statday'].forEach(id => $(id).addEventListener('change', renderStats));
    $('statcopy').addEventListener('click', async () => {
      const t = statText();
      if (!t) return;
      try { await navigator.clipboard.writeText(t); $('statmsg').textContent = '통계를 복사했습니다.'; }
      catch (e) { $('statmsg').textContent = '복사하지 못했습니다.'; }
    });
    window.addEventListener('resize', renderStats);
  }

  /* ---------- DSA에서 발작 찍기 ---------- */
  function pickMsg(t) { $('pickmsg').textContent = t; $('pickmsg').hidden = !t; }
  function addSzMark(t0, t1, side, note) {
    const f = fileAt(t0) || fileAt(t1 - 1) || S.files.find(x => x.endMs > t0 && x.startMs < t1);
    if (!f) { pickMsg('이 구간에는 기록이 없어 표시할 수 없습니다.'); return false; }
    let id = Date.now();
    while (marks.some(m => m.id === id)) id++;
    marks.push({ id: id, t0: t0, t1: t1, type: 'sz', side: side || '양측', note: note || '', file: f.name });
    writeList(MARK_KEY, marks);
    renderMarks(); drawCursor(); drawRaw();
    pickMsg('발작으로 표시했습니다: ' + fmtSpan(t0, t1) + ' (' + fmtLen(t1 - t0) + '). 아래 원본 뇌파로 확인하세요. 다시 누르면 지워집니다.');
    return true;
  }
  /* 찍기 상태에서 한 번 누름: 표시된 발작이면 지우고, 자동 후보(파워 급증)면 발작으로 표시한다 */
  function pickTap(t, tol) {
    const dist = m => (t < m.t0 ? m.t0 - t : t > m.t1 ? t - m.t1 : 0);
    const hit = sesMarks().filter(m => m.type === 'sz' && dist(m) <= tol).sort((x, y) => dist(x) - dist(y))[0];
    if (hit) {
      marks = marks.filter(x => x.id !== hit.id);
      writeList(MARK_KEY, marks);
      if (editing && editing.id === hit.id) closeEditor();
      renderMarks(); drawCursor(); drawRaw();
      pickMsg('발작 표시를 지웠습니다: ' + fmtSpan(hit.t0, hit.t1));
      return;
    }
    const near = cands.filter(c => c.kind === 'surge' && dist(c) <= tol).sort((x, y) => dist(x) - dist(y))[0];
    if (near) {
      if (addSzMark(near.t0, near.t1, near.side, '자동 후보(파워 급증): ' + near.detail)) gotoRaw(Math.max(S.tl.t0, near.t0 - pageMs() / 4));
      return;
    }
    gotoRaw(t - pageMs() / 2);
    pickMsg('여기에는 자동 후보가 없습니다. 발작 구간의 처음부터 끝까지 끌어서 지정하세요.');
  }
  function setPick(on) {
    S.pick = on; S.pickLive = null;
    $('szpick').classList.toggle('primary', on);
    $('szpick').textContent = on ? '발작 찍기 켜짐' : '발작 찍기';
    $('dsahint').textContent = on
      ? '빨간 줄(자동 후보) 누르기: 발작으로 표시 · 끌기: 구간 지정(표시 위에서 끌면 그 구간으로 고침) · 표시된 발작 누르기: 지우기'
      : '누르기·끌기: 막대 이동 · 길게 누른 뒤 끌기: 앞뒤 시간·기록 · 두 손가락: 확대';
    pickMsg('');
    drawCursor();
  }

  /* ---------- 구글 드라이브의 공개 폴더에서 열기 ----------
     폴더가 ‘링크가 있는 모든 사용자: 보기’로 공유되어 있어야 하고, 구글 API 키가 필요하다.
     주소와 키는 이 기기에만 저장한다(팀원에게는 ‘팀 공유 링크’로 한 번에 넘긴다) */
  const DRIVE_KEY = 'sedline-eeg-drive', DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
  let driveCfg = { folder: '', key: '' }, driveGroups = [], driveBusy = false;
  const driveMsg = t => { $('drivemsg').textContent = t || ''; };
  const driveFolderId = u => { const m = /\/folders\/([\w-]{10,})/.exec(u) || /[?&]id=([\w-]{10,})/.exec(u) || /^([\w-]{20,})$/.exec(String(u).trim()); return m ? m[1] : ''; };
  function driveLoadCfg() {
    try { const c = JSON.parse(localStorage.getItem(DRIVE_KEY) || 'null'); if (c && typeof c.folder === 'string' && typeof c.key === 'string') driveCfg = { folder: c.folder, key: c.key }; } catch (e) { /* 없음 */ }
  }
  async function driveGet(url) {
    let r;
    try { r = await fetch(url); } catch (e) { throw new Error('인터넷 연결을 확인해 주세요'); }
    if (r.ok) return r;
    let why = '';
    try { const j = await r.json(); why = (j && j.error && j.error.message) || ''; } catch (e) { /* 본문 없음 */ }
    if (r.status === 404) throw new Error('폴더를 찾지 못했습니다. 폴더가 ‘링크가 있는 모든 사용자: 보기’로 공유되어 있는지 확인해 주세요');
    if (r.status === 400 || r.status === 403) throw new Error('구글이 거절했습니다(' + r.status + '). API 키와 폴더 공유 설정을 확인해 주세요' + (why ? ' · ' + why : ''));
    throw new Error('구글 드라이브 오류 ' + r.status + (why ? ' · ' + why : ''));
  }
  async function driveList(folderId) {
    const out = [];
    let token = '';
    do {
      const q = encodeURIComponent("'" + folderId + "' in parents and trashed = false");
      const r = await driveGet(DRIVE_API + '?q=' + q + '&fields=' + encodeURIComponent('nextPageToken,files(id,name,size,mimeType)') +
        '&pageSize=1000&orderBy=name&supportsAllDrives=true&includeItemsFromAllDrives=true&key=' + encodeURIComponent(driveCfg.key) + (token ? '&pageToken=' + encodeURIComponent(token) : ''));
      const j = await r.json();
      (j.files || []).forEach(f => out.push(f));
      token = j.nextPageToken || '';
    } while (token);
    return out;
  }
  /* EDF 파일이 바로 들어 있는 폴더를 하나의 묶음으로 본다(두 단계 아래까지 찾는다) */
  async function driveScan(folderId, name, depth, groups) {
    const items = await driveList(folderId);
    const edf = items.filter(f => /\.edf$/i.test(f.name) && Number(f.size) > 0);
    if (edf.length) groups.push({ name: name, files: edf });
    if (depth >= 2) return;
    for (const d of items.filter(f => f.mimeType === 'application/vnd.google-apps.folder')) await driveScan(d.id, d.name, depth + 1, groups);
  }
  /* 머리말은 앞부분만, 본문은 파일을 한 번 통째로 받아 두고 잘라 쓴다(앱에 저장이 끝나면 저장된 사본으로 바뀐다) */
  function driveSource(f) {
    const url = DRIVE_API + '/' + encodeURIComponent(f.id) + '?alt=media&supportsAllDrives=true&key=' + encodeURIComponent(driveCfg.key);
    const size = Number(f.size);
    let whole = null;
    const all = () => whole || (whole = driveGet(url).then(r => r.blob()).catch(e => { whole = null; throw e; }));
    return { name: f.name, size: size, slice: async (a, b) => {
      if (!whole && b <= 65536) {
        try {
          const r = await fetch(url, { headers: { Range: 'bytes=' + a + '-' + (b - 1) } });
          if (r.status === 206) return await r.arrayBuffer();
        } catch (e) { /* 일부만 받기가 안 되면 통째로 */ }
      }
      return (await all()).slice(a, b).arrayBuffer();
    } };
  }
  function driveRenderGroups() {
    const sel = $('drivesel');
    sel.innerHTML = driveGroups.map((g, i) => '<option value="' + i + '">' + esc(g.name) + ' · ' + g.files.length + '개(' + Math.round(g.files.reduce((s2, f) => s2 + Number(f.size), 0) / 1048576) + 'MB)</option>').join('');
    $('driverow').hidden = !driveGroups.length;
  }
  async function driveRefresh(autoOpen) {
    if (driveBusy) return;
    const id = driveFolderId(driveCfg.folder);
    if (!id || !driveCfg.key) { $('driveset').open = true; driveMsg('드라이브 폴더 주소와 API 키를 넣고 ‘저장’을 눌러 주세요.'); return; }
    driveBusy = true;
    driveMsg('드라이브 폴더를 읽는 중…');
    try {
      const groups = [];
      await driveScan(id, '공유 폴더', 0, groups);
      groups.sort((x, y) => (x.name < y.name ? 1 : x.name > y.name ? -1 : 0));    // 이름에 날짜가 있어 최근 것이 위로 온다
      driveGroups = groups;
      driveRenderGroups();
      if (!groups.length) { driveMsg('이 폴더에서 EDF 파일을 찾지 못했습니다.'); return; }
      driveMsg('기록 묶음 ' + groups.length + '개를 찾았습니다. 가장 최근 것이 위에 있습니다.');
      if (autoOpen) { driveBusy = false; await driveOpen(0); }
    } catch (e) { driveMsg((e && e.message) || String(e)); }
    finally { driveBusy = false; }
  }
  async function driveOpen(i) {
    const g = driveGroups[i];
    if (!g) return;
    driveMsg('‘' + g.name + '’ 파일 ' + g.files.length + '개를 받는 중입니다. 다 받으면 앱에 저장되어 인터넷 없이도 보입니다.');
    try { await openSources(g.files.map(driveSource), { origin: 'drive' }); driveMsg(S.origin === 'drive' && S.tl ? '‘' + g.name + '’을 열었습니다.' : ''); }
    catch (e) { driveMsg('열지 못했습니다: ' + ((e && e.message) || e)); }
  }
  const b64u = t => btoa(unescape(encodeURIComponent(t))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64u = t => decodeURIComponent(escape(atob(t.replace(/-/g, '+').replace(/_/g, '/'))));
  function bindDrive() {
    driveLoadCfg();
    // 팀 공유 링크(#drive=…)로 들어왔으면 설정을 받아 적고 주소에서 지운다
    const m = /[#&]drive=([\w-]+)/.exec(location.hash) || /[?&]drive=([\w-]+)/.exec(location.search);
    let fromLink = false;
    // 카카오톡 안의 브라우저는 설치한 앱과 저장 공간이 달라 설정이 앱에 들어가지 않는다. Chrome으로 넘긴다
    // 새 판을 받느라 화면이 한 번 다시 열려도 ‘링크로 들어옴’을 잊지 않는다
    try { if (sessionStorage.getItem('drive-auto')) fromLink = true; } catch (e) { /* 무시 */ }
    const kakao = !!m && /KAKAOTALK/i.test(navigator.userAgent), here = location.href;
    if (m) {
      try {
        const c = JSON.parse(unb64u(m[1]));
        if (c && driveFolderId(c.f || '') && typeof c.k === 'string' && c.k) { driveCfg = { folder: c.f, key: c.k }; localStorage.setItem(DRIVE_KEY, JSON.stringify(driveCfg)); fromLink = true; try { sessionStorage.setItem('drive-auto', '1'); } catch (e2) { /* 무시 */ } }
      } catch (e) { /* 잘못된 링크는 무시 */ }
      try { history.replaceState(null, '', location.pathname + location.search.replace(/[?&]drive=[\w-]+/, '').replace(/^&/, '?')); } catch (e) { /* 무시 */ }
    }
    $('drivefolder').value = driveCfg.folder; $('drivekey').value = driveCfg.key;
    const show = on => { $('drivebox').hidden = !on; $('drive').classList.toggle('primary', on); };
    $('drive').addEventListener('click', () => {
      const on = $('drivebox').hidden;
      show(on);
      if (on) driveRefresh(false);
    });
    $('drivesave').addEventListener('click', () => {
      const f = $('drivefolder').value.trim(), k = $('drivekey').value.trim();
      if (!driveFolderId(f)) { driveMsg('드라이브 폴더 주소가 맞지 않습니다. 폴더를 연 화면의 주소(…/folders/…)를 붙여 넣어 주세요.'); return; }
      if (!k) { driveMsg('API 키를 넣어 주세요.'); return; }
      driveCfg = { folder: f, key: k };
      try { localStorage.setItem(DRIVE_KEY, JSON.stringify(driveCfg)); } catch (e) { /* 저장 못 해도 이번에는 쓴다 */ }
      $('driveset').open = false;
      driveRefresh(false);
    });
    $('drivelink').addEventListener('click', async () => {
      if (!driveFolderId(driveCfg.folder) || !driveCfg.key) { driveMsg('먼저 주소와 API 키를 저장해 주세요.'); return; }
      const link = location.origin + location.pathname + '#drive=' + b64u(JSON.stringify({ f: driveCfg.folder, k: driveCfg.key }));
      try { await navigator.clipboard.writeText(link); driveMsg('팀 공유 링크를 복사했습니다. 팀원이 이 링크를 한 번 열면 설정이 들어갑니다.'); }
      catch (e) { driveMsg('복사하지 못했습니다.'); }
    });
    $('drivereload').addEventListener('click', () => driveRefresh(false));
    $('driveopen').addEventListener('click', () => driveOpen(Number($('drivesel').value) || 0));
    if (kakao) {
      show(true);
      $('drivemsg').innerHTML = '카카오톡 안에서 열렸습니다. Chrome으로 넘어가는 중입니다… 넘어가지 않으면 <a href="intent://' + esc(location.host + location.pathname + '?drive=' + m[1]) + '#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=' + encodeURIComponent(here) + ';end">여기를 눌러 Chrome으로 열기</a>';
      try { location.href = 'kakaotalk://web/openExternal?url=' + encodeURIComponent(here); } catch (e) { /* 무시 */ }
    } else if (fromLink) { show(true); driveMsg('팀 공유 링크의 설정을 받았습니다. 가장 최근 기록을 엽니다.'); driveRefresh(true); setTimeout(() => { try { sessionStorage.removeItem('drive-auto'); } catch (e) { /* 무시 */ } }, 5000); }
  }

  /* ---------- 그리기 묶음과 이벤트 ---------- */
  let raf = 0;
  function drawAll() { drawDSA(); drawTrend(); drawRaw(); }
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; drawDSA(); drawTrend(); });
  }

  /* DSA·추세
     누르기: 그 시각으로 · 끌기: 커서(막대)가 손가락을 따라감 · 길게 누른 뒤 끌기: 화면을 앞뒤 시간으로 이동
     (끝을 넘겨 끌면 이전·다음 기록) · 두 손가락: 확대·축소 */
  const HOLD_MS = 380;
  function bindTimeline(el) {
    const pts = new Map();
    let g = null, scrubRaf = 0, scrubT = 0;
    const tAt = cx => { const r = el.getBoundingClientRect(); return S.viewStart + (cx - r.left) / r.width * S.viewSpan; };
    const two = () => { const a = Array.from(pts.values()); return [a[0].x, a[1].x]; };
    const setFlags = (grab, hold) => { if (S.grab !== grab || S.hold !== hold) { S.grab = grab; S.hold = hold; drawCursor(); } };
    const stopTimer = () => { if (g && g.timer) { clearTimeout(g.timer); g.timer = 0; } };
    const setEdge = over => {                                 // over: 끝을 넘겨 끈 양(화면 너비 대비). 음수 = 더 앞(과거)쪽
      const dir = over <= -EDGE_SHOW ? -1 : over >= EDGE_SHOW ? 1 : 0;
      const ses = dir ? S.sessions[S.sesIdx + dir] : null;
      const ready = Math.abs(over) >= EDGE_GO;
      const next = !dir ? null : { dir: dir, ready: ready && !!ses, text: ses
        ? (dir < 0 ? '◀ 이전 기록 ' : '다음 기록 ▶ ') + sessionLabel(ses) + (ready ? ' · 손을 떼면 이동' : ' · 더 끌면 이동')
        : (dir < 0 ? '더 앞의 기록이 없습니다' : '더 뒤의 기록이 없습니다') + (S.viewSpan >= totalSpan() - 1000 ? ' (지금 기록 전체가 보이는 중)' : '') };
      if ((S.edge && S.edge.text) !== (next && next.text)) { S.edge = next; drawCursor(); }
    };
    const startPan = x => { g = { mode: 'pan', x: x, start: S.viewStart, moved: false, timer: 0 }; setFlags(false, true); };
    el.addEventListener('contextmenu', e => e.preventDefault());       // 길게 눌러도 메뉴가 뜨지 않게
    el.addEventListener('pointerdown', e => {
      if (!S.tl) return;
      pts.set(e.pointerId, { x: e.clientX });
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* 일부 브라우저는 지원하지 않음 */ }
      if (pts.size === 1) {
        g = { mode: 'wait', x: e.clientX, moved: false, timer: 0 };
        const mine = g;
        g.timer = setTimeout(() => {                           // 움직이지 않고 누르고 있으면 화면 이동으로 바뀐다
          if (g !== mine || g.mode !== 'wait') return;
          const p = Array.from(pts.values())[0];
          startPan(p ? p.x : mine.x);
          try { if (navigator.vibrate) navigator.vibrate(15); } catch (err) { /* 진동 없는 기기 */ }
        }, HOLD_MS);
      } else if (pts.size === 2) {
        stopTimer();
        if (S.pickLive) { S.pickLive = null; pickMsg(''); drawCursor(); }   // 구간을 끌던 중 두 번째 손가락: 지정 취소
        const xs = two();
        setEdge(0);
        setFlags(false, false);
        g = { mode: 'pinch', d0: Math.max(24, Math.abs(xs[0] - xs[1])), span0: S.viewSpan, tMid: tAt((xs[0] + xs[1]) / 2) };
      }
    });
    el.addEventListener('pointermove', e => {
      const p = pts.get(e.pointerId);
      if (!g || !p) return;
      p.x = e.clientX;
      const r = el.getBoundingClientRect();
      if (g.mode === 'pinch') {
        if (pts.size < 2) return;
        const xs = two(), d = Math.max(24, Math.abs(xs[0] - xs[1]));
        const fx = ((xs[0] + xs[1]) / 2 - r.left) / r.width;
        S.viewSpan = Math.max(60000, Math.min(totalSpan(), g.span0 * g.d0 / d));
        S.viewStart = g.tMid - fx * S.viewSpan;
        clampView();
        schedule();
        return;
      }
      const dx = e.clientX - g.x;
      if (g.mode === 'wait') {
        if (Math.abs(dx) < 8) return;
        stopTimer();
        if (S.pick && el.id === 'dsaov') { g.mode = 'pick'; g.t0 = tAt(g.x); }   // 찍기 상태: 끌어서 발작 구간을 지정
        else { g.mode = 'cursor'; setFlags(true, false); }     // 바로 끌면 커서(막대)를 옮긴다
      }
      if (g.mode === 'pick' && !S.pick) { g.mode = 'none'; return; }   // 끄는 중에 찍기를 끄면 그만둔다
      if (g.mode === 'none') return;
      if (g.mode === 'pick') {
        g.moved = true;
        const lim = v => Math.max(S.tl.t0, Math.min(S.tl.tEnd, v)), t = tAt(e.clientX);
        S.pickLive = { t0: lim(Math.min(g.t0, t)), t1: lim(Math.max(g.t0, t)) };
        pickMsg('구간: ' + fmtSpan(S.pickLive.t0, S.pickLive.t1) + ' (' + fmtLen(S.pickLive.t1 - S.pickLive.t0) + ')');
        drawCursor();
        return;
      }
      if (g.mode === 'cursor') {
        g.moved = true;
        const px = e.clientX - r.left;
        if (S.viewSpan < totalSpan() - 1000) {                 // 확대해 보는 중이면 가장자리에서 화면을 함께 민다
          if (px < 24) S.viewStart -= S.viewSpan * 0.02; else if (px > r.width - 24) S.viewStart += S.viewSpan * 0.02;
          clampView();
        }
        scrubT = S.viewStart + Math.max(0, Math.min(r.width, px)) / r.width * S.viewSpan - pageMs() / 2;
        if (!scrubRaf) scrubRaf = requestAnimationFrame(() => { scrubRaf = 0; if (S.grab) { gotoRaw(scrubT, true); drawDSA(); } });
        return;
      }
      // 화면 이동(길게 누른 뒤)
      if (!g.moved && Math.abs(dx) < 4) return;
      g.moved = true;
      const want = g.start - dx / r.width * S.viewSpan;
      S.viewStart = want;
      clampView();
      setEdge((want - S.viewStart) / S.viewSpan);             // 기록의 끝에 닿은 뒤 더 끈 양
      schedule();
    });
    const end = e => {
      pts.delete(e.pointerId);
      if (!g) return;
      if (g.mode === 'pinch') {                                // 한 손가락이 남으면 그 손가락으로 화면 이동을 잇는다
        if (pts.size === 1) startPan(Array.from(pts.values())[0].x);
        else if (pts.size === 0) g = null;
        return;
      }
      stopTimer();
      const d = g; g = null;
      const edge = S.edge;
      setEdge(0);
      setFlags(false, false);
      if (d.mode === 'pick') {
        const pl = S.pickLive; S.pickLive = null;
        if (e.type === 'pointercancel' || !pl || !S.pick) { pickMsg(''); drawCursor(); return; }
        if (pl.t1 - pl.t0 < 5000) { pickMsg('구간이 너무 짧습니다(5초 미만). 화면을 확대한 뒤 다시 끌어 주세요.'); drawCursor(); return; }
        // 끈 구간에 걸친 발작 표시가 있으면 그것을 새 구간으로 바꾼다(너무 넓게 찍힌 것을 고칠 때)
        const old = sesMarks().filter(m => m.type === 'sz' && m.t0 < pl.t1 && m.t1 > pl.t0);
        if (old.length) {
          const ids = new Set(old.map(m => m.id));
          marks = marks.filter(m => !ids.has(m.id));
          if (editing && ids.has(editing.id)) closeEditor();
        }
        const side = old.length === 1 ? old[0].side : '양측';
        if (addSzMark(pl.t0, pl.t1, side, 'DSA에서 구간 지정')) {
          if (old.length) pickMsg('발작 구간을 고쳤습니다: ' + fmtSpan(pl.t0, pl.t1) + ' (' + fmtLen(pl.t1 - pl.t0) + ')' + (old.length > 1 ? ' · 겹친 표시 ' + old.length + '개를 하나로 바꿈' : ''));
          gotoRaw(Math.max(S.tl.t0, pl.t0 - pageMs() / 4));
        } else if (old.length) { writeList(MARK_KEY, marks); renderMarks(); drawCursor(); drawRaw(); }
        return;
      }
      if (d.mode === 'cursor') { gotoRaw(S.rawT); return; }
      if (e.type === 'pointercancel') return;
      if (d.mode === 'wait' && S.pick && el.id === 'dsaov') { pickTap(tAt(e.clientX), S.viewSpan * 8 / el.getBoundingClientRect().width); return; }
      if (d.mode === 'wait') { gotoRaw(tAt(e.clientX) - pageMs() / 2); return; }
      if (d.moved && edge && edge.ready) {                     // 앞 기록으로 가면 그 끝을, 뒤 기록으로 가면 그 처음을 보여 준다
        const ses = S.sessions[S.sesIdx + edge.dir];
        showSession(S.sesIdx + edge.dir, null, edge.dir < 0 ? ses.endMs - pageMs() : ses.startMs);
      }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('wheel', e => {
      if (!S.tl) return;
      e.preventDefault();
      const r = el.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width;
      const t = S.viewStart + fx * S.viewSpan;
      const k = e.deltaY > 0 ? 1.25 : 0.8;
      S.viewSpan = Math.max(60000, Math.min(totalSpan(), S.viewSpan * k));
      S.viewStart = t - fx * S.viewSpan;
      clampView();
      schedule();
    }, { passive: false });
  }

  /* 원본 뇌파: 손가락을 따라 연속으로 움직인다 */
  function bindRaw() {
    const cv = $('raw');
    let st = null, rafId = 0;
    cv.addEventListener('pointerdown', e => {
      if (!S.tl || st) return;
      st = { id: e.pointerId, x: e.clientX, t: S.rawT, moved: false };
      try { cv.setPointerCapture(e.pointerId); } catch (err) { /* 무시 */ }
    });
    cv.addEventListener('pointermove', e => {
      if (!st || e.pointerId !== st.id) return;
      const dx = e.clientX - st.x;
      if (!st.moved && Math.abs(dx) < 6) return;
      st.moved = true;
      const w = cv.getBoundingClientRect().width;
      S.rawT = Math.max(S.tl.t0, Math.min(st.t - dx / w * pageMs(), S.tl.tEnd - 1000));
      if (!rafId) rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (rawCovers()) drawRaw(); else { drawRaw(); loadRaw(); }
        drawCursor();
      });
    });
    const end = e => {
      if (!st || e.pointerId !== st.id) return;
      const moved = st.moved;
      st = null;
      if (!moved) return;
      if (keepCursorVisible()) drawDSA(); else drawCursor();
      drawTrend();
      if (!rawCovers()) loadRaw();
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
  }

  /* ---------- 지난번에 연 뒤 새로 들어온 자료 ----------
     기록마다 "그때 자료가 어디까지 있었는지"를 기억해 두고, 다음에 더 긴 자료를 열면 그 경계부터 보여 준다 */
  const SEEN_KEY = 'sedline-eeg-seen';
  function updateSeen(files, tl) {
    S.newFrom = NaN; S.newAt = NaN;
    if (S.origin !== 'file' && S.origin !== 'folder' && S.origin !== 'drive' && S.origin !== 'lib') return;
    let seen = readList(SEEN_KEY).filter(q => q && Array.isArray(q.names) && isFinite(q.lastEnd));
    const names = files.map(f => f.name), set = new Set(names), now = Date.now();
    let r = seen.find(q => q.names.some(n => set.has(n)));        // 같은 이름의 파일이 하나라도 있으면 같은 기록
    if (!r) { r = { names: [], lastEnd: tl.tEnd, lastAt: now, prevEnd: null, prevAt: null }; seen.push(r); }
    else if (tl.tEnd > r.lastEnd + 60000) { r.prevEnd = r.lastEnd; r.prevAt = r.lastAt; r.lastEnd = tl.tEnd; r.lastAt = now; }
    r.names = Array.from(new Set(r.names.concat(names))).slice(-400);
    if (seen.length > 60) seen = seen.slice(-60);
    writeList(SEEN_KEY, seen);
    if (isFinite(r.prevEnd) && r.prevEnd !== null && r.prevEnd > files[0].startMs + 30000 && r.prevEnd < tl.tEnd - 30000) { S.newFrom = r.prevEnd; S.newAt = r.prevAt; }
  }
  /* 새 자료의 시작점. 경계가 기록이 빈 곳이면 그 뒤 첫 기록의 시작 */
  function newStart() {
    if (fileAt(S.newFrom)) return S.newFrom;
    const nx = S.files.find(f => f.startMs >= S.newFrom);
    return nx ? nx.startMs : S.newFrom;
  }
  function showNewInfo() {
    const on = !!S.tl && isFinite(S.newFrom);
    $('jumpnew').hidden = !on;
    $('autonewwrap').hidden = !on;
    if (!on) $('autonew').checked = false;
    $('newinfo').hidden = !on;
    if (on) $('newinfo').textContent = '지난번(' + md(S.newAt) + ' ' + fmtTime(S.newAt) + '에 열었을 때) 이후 새로 들어온 자료: ' +
      fmtSpan(S.newFrom, S.tl.tEnd) + ' (' + fmtLen(S.tl.tEnd - S.newFrom) + '). 그 시작점부터 보여 줍니다. DSA의 초록 선이 경계입니다.';
  }
  function drawNewLine(ctx, w, h) {
    if (!isFinite(S.newFrom)) return;
    const x = (S.newFrom - S.viewStart) / S.viewSpan * w;
    if (x < 0 || x > w) return;
    ctx.fillStyle = '#69f0ae';
    for (let y = 0; y < h - AXIS_H; y += 8) ctx.fillRect(Math.round(x) - 1, y, 2, 5);
    ctx.font = '700 11px system-ui, sans-serif'; ctx.textBaseline = 'middle';
    const right = x < w - 70, tw = ctx.measureText('새 자료 ▶').width + 10, bx = right ? x + 3 : x - 3 - tw, by = h - AXIS_H - 30;
    ctx.fillStyle = '#0a0d12'; ctx.fillRect(bx, by, tw, 18);
    ctx.fillStyle = '#69f0ae'; ctx.textAlign = 'left'; ctx.fillText(right ? '새 자료 ▶' : '◀ 지난번', bx + 5, by + 9.5);
  }

  /* 날짜·시각 바로가기: 기록이 있는 날짜를 목록으로 고르고(다른 기록이면 그 기록을 연다), 시각을 넣는다 */
  const DOW = ['일', '월', '화', '수', '목', '금', '토'];
  const dayStart = ms => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  let days = [];
  function setupJump() {
    days = [];
    S.sessions.forEach((ses, si) => {
      for (let d = dayStart(ses.startMs); d < ses.endMs; d = dayStart(d + 26 * 3600000)) {       // 26시간 뒤의 0시 = 다음 날 0시
        const a = Math.max(d, ses.startMs), b = Math.min(dayStart(d + 26 * 3600000), ses.endMs);
        if (b > a) days.push({ si: si, day: d, a: a, b: b });
      }
    });
    $('jumpd').innerHTML = days.map((q, i) => { const d = new Date(q.day);
      return '<option value="' + i + '">' + (d.getMonth() + 1) + '/' + d.getDate() + '(' + DOW[d.getDay()] + ') ' + fmtTime(q.a) + '~' + fmtTime(q.b - 1000) + '</option>'; }).join('');
    $('jumpmsg').textContent = '';
    syncJump();
  }
  function syncJump() {
    if (!S.tl || !days.length) return;
    const i = days.findIndex(q => q.si === S.sesIdx && S.rawT >= q.a - 1000 && S.rawT < q.b);
    if (i >= 0 && document.activeElement !== $('jumpd')) $('jumpd').value = String(i);
    if (document.activeElement !== $('jumph')) $('jumph').value = fmtTime(S.rawT);
  }
  async function jumpTo(t, si) {
    if (!S.tl || !isFinite(t)) return;
    if (si !== undefined && si !== S.sesIdx) { await showSession(si, null, t); if (S.sesIdx !== si) return; }
    let msg = '';
    if (t < S.files[0].startMs - 60000 || t >= S.tl.tEnd) {
      $('jumpmsg').textContent = '이 날의 기록 범위(' + fmtSpan(S.files[0].startMs, S.tl.tEnd) + ') 밖입니다.';
      syncJump();
      return;
    }
    t = Math.max(t, S.files[0].startMs);
    if (!fileAt(t)) {                                         // 기록이 비어 있는 시각: 그 뒤에 처음 시작하는 기록으로
      const nx = S.files.find(f => f.startMs > t);
      if (!nx) { $('jumpmsg').textContent = '그 시각 이후에는 기록이 없습니다.'; return; }
      msg = '그 시각에는 기록이 없어 다음 기록의 시작(' + fmtTime(nx.startMs, true) + ')으로 갔습니다.';
      t = nx.startMs;
    }
    $('jumpmsg').textContent = msg;
    if (S.viewSpan < totalSpan() - 1000) { S.viewStart = t - S.viewSpan / 2; clampView(); drawDSA(); }
    gotoRaw(t);
  }
  function bindJump() {
    $('jumpd').addEventListener('change', () => {              // 날짜를 고르면 그날 기록이 시작되는 곳으로
      const q = days[Number($('jumpd').value)];
      $('jumpd').blur();
      if (q) jumpTo(q.a, q.si);
    });
    const byTime = () => {
      const q = days[Number($('jumpd').value)], m = /^(\d{1,2}):(\d{2})/.exec($('jumph').value);
      $('jumph').blur();
      if (!q || !m) { $('jumpmsg').textContent = '시각을 넣어 주세요.'; return; }
      const d = new Date(q.day);
      jumpTo(new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[1]), Number(m[2])).getTime(), q.si);
    };
    $('jumph').addEventListener('change', byTime);
    $('jumpgo').addEventListener('click', byTime);
    $('jumpnew').addEventListener('click', () => { if (isFinite(S.newFrom)) jumpTo(newStart()); });
    $('jumpfirst').addEventListener('click', () => jumpTo(S.files.length ? S.files[0].startMs : NaN));
    $('jumplast').addEventListener('click', () => { if (S.tl) jumpTo(Math.max(S.files[0].startMs, S.tl.tEnd - pageMs())); });
    $('jumpback').addEventListener('click', () => { if (S.tl) jumpTo(Math.max(S.files[0].startMs, S.rawT - 3600000)); });
    $('jumpfwd').addEventListener('click', () => { if (S.tl) jumpTo(Math.min(S.tl.tEnd - pageMs(), S.rawT + 3600000)); });
  }

  /* 새 판 받기: 앱 파일 캐시만 비우고 다시 읽는다. 저장해 둔 기록·표시·판독문은 그대로 둔다 */
  async function forceUpdate() {
    $('update').textContent = '확인 중…';
    try {
      if (window.caches) { const ks = await caches.keys(); await Promise.all(ks.filter(k => k.startsWith('sedline-eeg-')).map(k => caches.delete(k))); }
      if (navigator.serviceWorker) { const regs = await navigator.serviceWorker.getRegistrations(); await Promise.all(regs.map(r => r.unregister())); }
    } catch (e) { /* 그래도 다시 읽는다 */ }
    location.replace(location.pathname + '?v=' + Date.now());
  }

  /* 이전·다음 파일의 처음으로 */
  function fileStep(dir) {
    if (!S.tl) return;
    let i = S.files.indexOf(fileAt(S.rawT));
    if (i < 0) {                                              // 공백에 있으면 가장 가까운 앞 파일을 기준으로
      i = -1;
      S.files.forEach((f, k) => { if (f.startMs <= S.rawT) i = k; });
      if (dir < 0) i += 1;
    }
    const nx = S.files[i + dir];
    if (!nx) {
      $('rawinfo').textContent = S.files.length === 1
        ? '파일을 하나만 열었습니다. ‘폴더’로 열거나 ‘파일’에서 여러 개를 함께 고르면 다음 파일로 바로 넘어갑니다.'
        : (dir > 0 ? '마지막 파일입니다.' : '첫 파일입니다.');
      return;
    }
    S.rawT = nx.startMs;
    if (S.viewSpan < totalSpan() - 1000) {                    // 확대해 보고 있으면 그 파일이 화면에 들어오게
      const dur = nx.endMs - nx.startMs;
      S.viewStart = dur <= S.viewSpan ? nx.startMs - (S.viewSpan - dur) / 2 : nx.startMs;
      clampView();
    }
    drawDSA(); drawTrend();
    loadRaw();
  }

  const PREFS = ['win', 'span', 'rows', 'fmax', 'metric', 'page', 'gain', 'montage', 'hp', 'lp', 'autolv', 'autosort'];
  const CHECKS = ['sef', 'notch', 'autoshow'];
  function savePrefs() {
    try {
      const o = {};
      PREFS.forEach(k => { o[k] = $(k).value; });
      CHECKS.forEach(k => { o[k] = $(k).checked; });
      o.winv = 2;
      localStorage.setItem('sedline-eeg-prefs', JSON.stringify(o));
    } catch (e) { /* 저장소를 못 써도 동작에는 지장 없음 */ }
  }
  function loadPrefs() {
    try {
      const o = JSON.parse(localStorage.getItem('sedline-eeg-prefs') || '{}');
      if (o.winv !== 2) delete o.win;
      PREFS.forEach(k => { if (o[k] !== undefined && Array.from($(k).options).some(p => p.value === o[k])) $(k).value = o[k]; });
      CHECKS.forEach(k => { if (typeof o[k] === 'boolean') $(k).checked = o[k]; });
    } catch (e) { /* 무시 */ }
  }

  function init() {
    $('ver').textContent = VERSION;
    loadPrefs();
    $('file').addEventListener('change', e => {
      const list = Array.from(e.target.files || []);
      if (list.length) openSources(list.map(fileSource), { origin: 'file' });
      e.target.value = '';
    });
    $('demo').addEventListener('click', async () => {
      setStatus('데모 자료를 만드는 중…');
      await tick();
      openSources(Demo.makeDemo().map(d => bufferSource(d.name, d.buffer)), { origin: 'demo' });
    });
    document.addEventListener('dragover', e => e.preventDefault());
    document.addEventListener('drop', e => {
      e.preventDefault();
      const list = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (list.length) openSources(list.map(fileSource), { origin: 'file' });
    });
    const on = (id, fn) => $(id).addEventListener('change', () => { savePrefs(); if (S.tl) fn(); });
    on('span', () => { applySpan(); drawDSA(); drawTrend(); });
    on('rows', () => { drawDSA(); drawTrend(); });
    on('fmax', drawDSA);
    on('sef', drawDSA);
    on('metric', drawTrend);
    on('page', () => { keepCursorVisible(); drawDSA(); drawTrend(); loadRaw(); });
    $('session').addEventListener('change', () => showSession(Number($('session').value)));
    $('win').addEventListener('change', () => {
      savePrefs();
      if (S.origin === 'folder' && hasStore()) reopenDir();      // 폴더로 연 상태면 새 범위로 바로 다시 읽는다
      else $('wininfo').textContent = '‘↻ edf’나 ‘폴더’로 다시 열면 이 범위로 읽습니다.';
    });
    $('fprev').addEventListener('click', () => fileStep(-1));
    $('fnext').addEventListener('click', () => fileStep(1));
    $('libclear').addEventListener('click', clearLibrary);
    if (window.showDirectoryPicker) {
      $('dir').hidden = false;
      $('dir').addEventListener('click', pickDir);
      $('redir').addEventListener('click', reopenDir);
      if (hasStore()) Store.get('dir').then(h => { if (h && h.name) showRedir(h.name); }).catch(() => { /* 무시 */ });
    }
    ['gain', 'montage', 'hp', 'lp', 'notch'].forEach(id => on(id, drawRaw));
    const db = () => {
      const lo = Number($('dblo').value), hi = Number($('dbhi').value);
      if (isFinite(lo) && isFinite(hi) && hi > lo) { S.dbLo = lo; S.dbHi = hi; if (S.tl) drawDSA(); }
    };
    $('dblo').addEventListener('change', db);
    $('dbhi').addEventListener('change', db);
    $('dbauto').addEventListener('click', () => { if (S.tl) { autoDb(); drawDSA(); } });
    $('prev').addEventListener('click', () => pageBy(-1));
    $('next').addEventListener('click', () => pageBy(1));
    document.addEventListener('keydown', e => {
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
      if (e.key === 'ArrowRight') pageBy(1);
      else if (e.key === 'ArrowLeft') pageBy(-1);
    });
    bindTimeline($('dsaov'));
    bindTimeline($('trend'));
    bindRaw();
    bindReading();
    bindAuto();
    bindStats();
    bindDrive();
    $('szpick').addEventListener('click', () => setPick(!S.pick));
    bindJump();
    $('update').addEventListener('click', forceUpdate);
    let rt = 0;
    window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (S.tl) drawAll(); }, 120); });
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      const hadSW = !!navigator.serviceWorker.controller;
      let reloaded = false;
      // 새 판이 설치되면 한 번 자동으로 다시 읽는다(처음 설치할 때는 제외)
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadSW && !reloaded) { reloaded = true; location.reload(); } });
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => { reg.update().catch(() => { /* 오프라인 */ }); })
        .catch(() => { /* 오프라인 저장 실패는 무시 */ });
    }
    window.SedlineApp = { state: S, loadSources: loadSources, openSources: openSources, bufferSource: bufferSource, gotoRaw: gotoRaw, fileStep: fileStep, detect: detectCandidates, cands: () => cands };
    if (!/[?&]fresh\b/.test(location.search)) restoreLibrary();
  }
  init();
})();
