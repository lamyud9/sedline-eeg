/* SedLine EEG 뷰어 — 화면과 동작 */
(function () {
  'use strict';
  const VERSION = 'v1.0.0';
  const BIN_SEC = 10, BIN_MS = BIN_SEC * 1000;
  const NF = DSP.GRID.n;
  const MAX_SPAN_DAYS = 31;
  const COLORS = ['#4fc3f7', '#ff8a65', '#81c784', '#f06292', '#ba68c8', '#ffd54f', '#4db6ac', '#a1887f'];
  const LUT = DSP.turboLUT();
  const POW = new Float64Array(256);                      // 저장된 1바이트 dB 값 → 선형 파워
  for (let i = 1; i < 256; i++) POW[i] = Math.pow(10, DSP.byteToDb(i) / 10);
  const $ = id => document.getElementById(id);

  const S = {
    files: [], tl: null, nCh: 0, labels: [], sides: [], sideGuess: false,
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

  async function readHeader(src) {
    let head = await src.slice(0, Math.min(src.size, 65536));
    try { return EDF.parseHeader(head, src.size); }
    catch (e) {
      if (!e.needBytes || e.needBytes > src.size) throw e;
      head = await src.slice(0, e.needBytes);
      return EDF.parseHeader(head, src.size);
    }
  }

  async function loadSources(srcs) {
    const my = ++S.loadToken;
    const notes = [];
    $('warn').hidden = true;
    setStatus('파일 머리말을 읽는 중…');
    setProgress(0);
    let files = [];
    for (const src of srcs) {
      try {
        const h = await readHeader(src);
        if (!h.eeg.length || h.nRecords < 1) throw new Error('뇌파 자료가 없습니다');
        files.push({ src: src, h: h, name: src.name });
        for (const w of h.warnings) notes.push(src.name + ': ' + w);
      } catch (e) { notes.push(src.name + ': 열 수 없음 — ' + e.message); }
    }
    if (my !== S.loadToken) return;
    if (!files.length) {
      setProgress(null);
      setStatus('열 수 있는 EDF 파일이 없습니다.');
      showNotes(notes);
      return;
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
    // 같은 파일을 두 번 고른 경우와 채널 수가 다른 파일 제외
    const nCh = Math.min(files[0].h.eeg.length, COLORS.length);
    const kept = [];
    for (const f of files) {
      if (f.h.eeg.length !== files[0].h.eeg.length) { notes.push(f.name + ': 채널 수가 달라 제외했습니다'); continue; }
      if (f.h.eeg.some((s, i) => s.label !== files[0].h.eeg[i].label)) { notes.push(f.name + ': 채널 이름·순서가 첫 파일과 달라 제외했습니다'); continue; }
      if (kept.some(k => k.startMs === f.startMs && k.h.nRecords === f.h.nRecords)) { notes.push(f.name + ': 같은 시각의 파일이 이미 있어 제외했습니다'); continue; }
      kept.push(f);
    }
    files = kept;
    for (let i = 1; i < files.length; i++) {
      if (files[i].startMs < files[i - 1].endMs - 1000) notes.push(files[i].name + ': 앞 파일과 시간이 겹칩니다(뒤 파일로 덮어씀)');
    }
    const t0 = Math.floor(files[0].startMs / BIN_MS) * BIN_MS;
    const tEnd = files.reduce((m, f) => Math.max(m, f.endMs), 0);
    const nBins = Math.ceil((tEnd - t0) / BIN_MS) + 1;
    if (nBins > MAX_SPAN_DAYS * 8640) {
      setProgress(null);
      setStatus('고른 파일들의 날짜 범위가 ' + MAX_SPAN_DAYS + '일을 넘습니다(' + fmtDate(t0) + ' ~ ' + fmtDate(tEnd) + '). 날짜가 가까운 파일끼리 나눠 여세요.');
      showNotes(notes);
      return;
    }
    const tl = { t0: t0, tEnd: tEnd, nBins: nBins, spec: [], met: [], cov: new Float32Array(nBins) };
    for (let c = 0; c < nCh; c++) {
      tl.spec.push(new Uint8Array(nBins * NF));
      const m = {};
      for (const k of DSP.METRICS) m[k] = new Float32Array(nBins).fill(NaN);
      tl.met.push(m);
    }
    const totalRecs = files.reduce((s, f) => s + f.h.nRecords, 0);
    let doneRecs = 0;
    for (let fi = 0; fi < files.length; fi++) {
      const f = files[fi], h = f.h, fs = h.fs;
      const binSamples = BIN_SEC * fs;
      const chunkRecs = Math.max(1, Math.round(600 / h.recordDuration));
      // 공통 시간축(10초 칸)에 맞춘다: 파일이 칸 중간에서 시작하면 첫 칸은 부분 구간(lead)
      const offMs = f.startMs - t0;
      const base = Math.floor(offMs / BIN_MS);
      const fracMs = offMs - base * BIN_MS;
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
          if (g < 0 || g >= nBins || !(cov > 0) || cov < tl.cov[g] - 0.02) continue;
          for (let c = 0; c < nCh; c++) {
            tl.spec[c].set(resAll[c].spec.subarray(i * NF, (i + 1) * NF), g * NF);
            for (const k of DSP.METRICS) tl.met[c][k][g] = resAll[c][k][i];
          }
          tl.cov[g] = cov;
        }
      };
      for (let r0 = 0; r0 < h.nRecords; r0 += chunkRecs) {
        const n = Math.min(chunkRecs, h.nRecords - r0);
        const buf = await f.src.slice(h.headerBytes + r0 * h.recordBytes, h.headerBytes + (r0 + n) * h.recordBytes);
        if (my !== S.loadToken) return;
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
        doneRecs += n;
        setProgress(doneRecs / totalRecs);
        setStatus('분석 중… 파일 ' + (fi + 1) + '/' + files.length);
        await tick();
        if (my !== S.loadToken) return;
      }
    }

    // 상태 갱신
    S.files = files; S.tl = tl; S.nCh = nCh;
    S.labels = files[0].h.eeg.slice(0, nCh).map(s => s.label || '?');
    S.sides = S.labels.map(sideOf);
    S.sideGuess = S.sides.some(s => !s);
    if (S.sideGuess) S.sides = S.labels.map((l, i) => (i % 2 === 0 ? 'L' : 'R'));   // L1,R1,L2,R2 순서로 가정
    S.raw = null;
    S.rawT = files[0].startMs;
    autoDb();
    applySpan();
    setProgress(null);
    $('main').hidden = false;
    summarize(notes);
    drawAll();
    loadRaw();
  }

  function showNotes(notes) {
    $('warn').hidden = !notes.length;
    $('warn').textContent = notes.join('\n');
  }

  function summarize(notes) {
    const fl = S.files, tl = S.tl;
    const rec = fl.reduce((s, f) => s + f.h.durationSec, 0);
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
      for (let i = 0; i < a.length; i++) if (!isNaN(a[i])) { cs += a[i]; cn++; }
    }
    const clipPct = cn ? 100 * cs / cn : 0;
    if (clipPct >= 0.5) msgs.push('전체 표본의 ' + clipPct.toFixed(1) + '%가 기록 범위 끝에서 잘렸습니다. 화면 진폭 설정(µV/mm)을 키우면 줄어듭니다.');
    showNotes(msgs);
    const h0 = fl[0].h;
    let html = '<div>채널당 기록 범위: ' + h0.eeg.slice(0, S.nCh).map(s =>
      esc(s.label) + ' ' + s.physMin + ' ~ ' + s.physMax + ' ' + esc(s.unit || '') + ' (폭 ' + (s.physMax - s.physMin).toFixed(1) + ')').join(' · ') + '</div>';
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
      ctx.font = '600 12px system-ui, sans-serif'; ctx.textBaseline = 'top';
      ctx.fillStyle = 'rgba(0,0,0,.55)'; ctx.fillRect(2, top + 2, ctx.measureText(row.label).width + 8, 16);
      ctx.fillStyle = '#fff'; ctx.fillText(row.label, 6, top + 4);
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

  function drawCursor() {
    const f = fit($('dsaov')), ctx = f.ctx;
    ctx.clearRect(0, 0, f.w, f.h);
    if (!S.tl) return;
    const x0 = (S.rawT - S.viewStart) / S.viewSpan * f.w;
    const x1 = (S.rawT + pageMs() - S.viewStart) / S.viewSpan * f.w;
    if (x1 < 0 || x0 > f.w) return;
    ctx.fillStyle = 'rgba(255,255,255,.22)';
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), f.h - AXIS_H);
    ctx.fillStyle = '#fff';
    ctx.fillRect(Math.round(x0) - 1, 0, 2, f.h - AXIS_H);
    ctx.beginPath(); ctx.moveTo(x0 - 6, 0); ctx.lineTo(x0 + 6, 0); ctx.lineTo(x0, 8); ctx.closePath(); ctx.fill();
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

  async function loadRaw() {
    const my = ++S.rawToken;
    const f = fileAt(S.rawT);
    if (!f) { S.raw = null; drawRaw(); return; }
    const h = f.h, fs = h.fs, spr = h.spr;
    const sT = (S.rawT - f.startMs) / 1000 * fs;
    const sA = Math.max(0, Math.floor(sT) - Math.round(4 * fs));        // 필터가 안정될 여유 4초
    const sB = Math.min(h.nRecords * spr, Math.ceil(sT + pageMs() / 1000 * fs) + 2);
    const r0 = Math.floor(sA / spr), r1 = Math.min(h.nRecords, Math.ceil(sB / spr));
    if (r1 <= r0) { S.raw = null; drawRaw(); return; }
    const buf = await f.src.slice(h.headerBytes + r0 * h.recordBytes, h.headerBytes + r1 * h.recordBytes);
    if (my !== S.rawToken) return;
    const dig = EDF.decodeRecords(buf, h, r1 - r0);
    S.raw = { f: f, fs: fs, first: r0 * spr, ch: dig.slice(0, S.nCh).map((d, i) => EDF.toPhysical(d, h.eeg[i])) };
    drawRaw();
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
    return defs.map(d => {
      const a = raw.ch[d[0]], x = new Float32Array(a.x), clip = new Uint8Array(a.clip);
      if (d[1] >= 0) {
        const b = raw.ch[d[1]];
        for (let i = 0; i < x.length; i++) { x[i] -= b.x[i]; clip[i] |= b.clip[i]; }
      }
      DSP.displayFilter(x, raw.fs, hp, lp, notch);
      return { label: d[1] >= 0 ? S.labels[d[0]] + '−' + S.labels[d[1]] : S.labels[d[0]], color: COLORS[d[0]], x: x, clip: clip };
    });
  }

  function drawRaw() {
    const f = fit($('raw')), ctx = f.ctx, w = f.w, h = f.h;
    ctx.fillStyle = '#0a0d12'; ctx.fillRect(0, 0, w, h);
    if (!S.tl) return;
    const pageS = pageMs() / 1000;
    $('rawinfo').textContent = fmtDate(S.rawT) + ' ' + fmtTime(S.rawT, true) + ' ~ ' + fmtTime(S.rawT + pageMs(), true) +
      (S.raw ? ' · ' + S.raw.f.name : '');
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
    if (!S.raw) {
      ctx.fillStyle = '#93a1b1'; ctx.font = '14px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
      ctx.fillText('이 시각에는 기록이 없습니다', w / 2, h / 2);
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

  function gotoRaw(t) {
    const tl = S.tl;
    S.rawT = Math.max(tl.t0, Math.min(t, tl.tEnd - 1000));
    if (!fileAt(S.rawT)) {                    // 공백에서 시작하지만 쪽 안에 기록이 시작되면 그 시작점으로
      const nx = S.files.find(f => f.startMs > S.rawT && f.startMs < S.rawT + pageMs());
      if (nx) S.rawT = nx.startMs;
    }
    if (keepCursorVisible()) { drawDSA(); drawTrend(); } else { drawCursor(); drawTrend(); }
    loadRaw();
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

  /* ---------- 그리기 묶음과 이벤트 ---------- */
  let raf = 0;
  function drawAll() { drawDSA(); drawTrend(); drawRaw(); }
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; drawDSA(); drawTrend(); });
  }

  function bindDSA() {
    const ov = $('dsaov');
    let drag = null;
    ov.addEventListener('pointerdown', e => {
      if (!S.tl) return;
      drag = { x: e.clientX, y: e.clientY, start: S.viewStart, moved: false };
      try { ov.setPointerCapture(e.pointerId); } catch (err) { /* 일부 브라우저는 지원하지 않음 */ }
    });
    ov.addEventListener('pointermove', e => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) < 8) return;
      drag.moved = true;
      const w = ov.getBoundingClientRect().width;
      S.viewStart = drag.start - dx / w * S.viewSpan;
      clampView();
      schedule();
    });
    const end = e => {
      if (!drag) return;
      const d = drag; drag = null;
      if (d.moved || e.type === 'pointercancel') return;
      const r = ov.getBoundingClientRect();
      const t = S.viewStart + (e.clientX - r.left) / r.width * S.viewSpan;
      gotoRaw(t - pageMs() / 2);
    };
    ov.addEventListener('pointerup', end);
    ov.addEventListener('pointercancel', end);
    ov.addEventListener('wheel', e => {
      if (!S.tl) return;
      e.preventDefault();
      const r = ov.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width;
      const tAt = S.viewStart + fx * S.viewSpan;
      const k = e.deltaY > 0 ? 1.25 : 0.8;
      S.viewSpan = Math.max(60000, Math.min(totalSpan(), S.viewSpan * k));
      S.viewStart = tAt - fx * S.viewSpan;
      clampView();
      schedule();
    }, { passive: false });
  }

  function bindRaw() {
    const cv = $('raw');
    let st = null;
    cv.addEventListener('pointerdown', e => { st = { x: e.clientX, y: e.clientY }; });
    cv.addEventListener('pointerup', e => {
      if (!st) return;
      const dx = e.clientX - st.x, dy = e.clientY - st.y;
      st = null;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) pageBy(dx < 0 ? 1 : -1);
    });
    cv.addEventListener('pointercancel', () => { st = null; });
  }

  const PREFS = ['span', 'rows', 'fmax', 'metric', 'page', 'gain', 'montage', 'hp', 'lp'];
  const CHECKS = ['sef', 'notch'];
  function savePrefs() {
    try {
      const o = {};
      PREFS.forEach(k => { o[k] = $(k).value; });
      CHECKS.forEach(k => { o[k] = $(k).checked; });
      localStorage.setItem('sedline-eeg-prefs', JSON.stringify(o));
    } catch (e) { /* 저장소를 못 써도 동작에는 지장 없음 */ }
  }
  function loadPrefs() {
    try {
      const o = JSON.parse(localStorage.getItem('sedline-eeg-prefs') || '{}');
      PREFS.forEach(k => { if (o[k] !== undefined && Array.from($(k).options).some(p => p.value === o[k])) $(k).value = o[k]; });
      CHECKS.forEach(k => { if (typeof o[k] === 'boolean') $(k).checked = o[k]; });
    } catch (e) { /* 무시 */ }
  }

  function init() {
    $('ver').textContent = VERSION;
    loadPrefs();
    $('file').addEventListener('change', e => {
      const list = Array.from(e.target.files || []);
      if (list.length) loadSources(list.map(fileSource));
      e.target.value = '';
    });
    $('demo').addEventListener('click', async () => {
      setStatus('데모 자료를 만드는 중…');
      await tick();
      loadSources(Demo.makeDemo().map(d => bufferSource(d.name, d.buffer)));
    });
    document.addEventListener('dragover', e => e.preventDefault());
    document.addEventListener('drop', e => {
      e.preventDefault();
      const list = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (list.length) loadSources(list.map(fileSource));
    });
    const on = (id, fn) => $(id).addEventListener('change', () => { savePrefs(); if (S.tl) fn(); });
    on('span', () => { applySpan(); drawDSA(); drawTrend(); });
    on('rows', () => { drawDSA(); drawTrend(); });
    on('fmax', drawDSA);
    on('sef', drawDSA);
    on('metric', drawTrend);
    on('page', () => { keepCursorVisible(); drawDSA(); drawTrend(); loadRaw(); });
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
    bindDSA();
    bindRaw();
    let rt = 0;
    window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (S.tl) drawAll(); }, 120); });
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
      navigator.serviceWorker.register('sw.js').catch(() => { /* 오프라인 저장 실패는 무시 */ });
    }
    window.SedlineApp = { state: S, loadSources: loadSources, bufferSource: bufferSource, gotoRaw: gotoRaw };
  }
  init();
})();
