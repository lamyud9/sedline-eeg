/* EDF(European Data Format) 읽기 — 16비트 EDF/EDF+ 연속 기록용 */
(function (root) {
  'use strict';

  function ascii(u8, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(u8[off + i]);
    return s.trim();
  }

  function parseStart(dateStr, timeStr) {
    const d = dateStr.split('.').map(Number);
    const t = timeStr.split('.').map(Number);
    if (d.length !== 3 || t.length !== 3 || d.concat(t).some(isNaN)) return null;
    const year = d[2] >= 85 ? 1900 + d[2] : 2000 + d[2];
    const ms = new Date(year, d[1] - 1, d[0], t[0], t[1], t[2]).getTime();
    return isNaN(ms) ? null : ms;
  }

  /* buf: 파일 앞부분(머리말 전체 포함), fileSize: 파일 전체 크기(바이트) */
  function parseHeader(buf, fileSize) {
    const u8 = new Uint8Array(buf);
    if (u8.length < 256) throw new Error('EDF 머리말(256바이트)보다 작은 파일입니다');
    const ns = parseInt(ascii(u8, 252, 4), 10);
    if (!(ns > 0 && ns <= 512)) throw new Error('EDF 형식이 아닙니다(신호 수를 읽을 수 없음)');
    const headerBytes = 256 + ns * 256;
    if (u8.length < headerBytes) {
      const e = new Error('머리말이 더 깁니다');
      e.needBytes = headerBytes;
      throw e;
    }
    const h = {
      version: ascii(u8, 0, 8),
      patient: ascii(u8, 8, 80),
      recording: ascii(u8, 88, 80),
      startDate: ascii(u8, 168, 8),
      startTime: ascii(u8, 176, 8),
      headerBytes: headerBytes,
      reserved: ascii(u8, 192, 44),
      nRecordsHeader: parseInt(ascii(u8, 236, 8), 10),
      recordDuration: parseFloat(ascii(u8, 244, 8)),
      ns: ns,
      signals: [],
      warnings: []
    };
    h.startMs = parseStart(h.startDate, h.startTime);
    if (h.startMs === null) h.warnings.push('시작 날짜·시간을 읽을 수 없습니다');

    const widths = [16, 80, 8, 8, 8, 8, 8, 80, 8, 32];
    const names = ['label', 'transducer', 'unit', 'physMin', 'physMax', 'digMin', 'digMax', 'prefilter', 'nSamples', 'reserved'];
    let off = 256;
    for (let i = 0; i < ns; i++) h.signals.push({ index: i });
    for (let f = 0; f < widths.length; f++) {
      for (let i = 0; i < ns; i++) {
        h.signals[i][names[f]] = ascii(u8, off, widths[f]);
        off += widths[f];
      }
    }
    let recOffset = 0;
    for (const s of h.signals) {
      for (const k of ['physMin', 'physMax', 'digMin', 'digMax']) s[k] = parseFloat(s[k]);
      s.nSamples = parseInt(s.nSamples, 10);
      if (!(s.nSamples > 0)) throw new Error('신호 "' + s.label + '"의 표본 수가 올바르지 않습니다');
      s.sampleOffset = recOffset;           // 레코드 안에서의 시작 위치(표본 단위)
      recOffset += s.nSamples;
      s.isAnnotation = /EDF Annotations/i.test(s.label);
      if (s.isAnnotation) continue;
      const dRange = s.digMax - s.digMin;
      s.scale = (s.physMax - s.physMin) / dRange;
      if (![s.physMin, s.physMax, s.digMin, s.digMax, s.scale].every(isFinite) || s.scale === 0) {
        // 보정값을 못 읽으면 디지털 값을 그대로 쓴다(진폭 단위는 믿을 수 없음)
        s.scale = 1; s.physMin = -32768; s.physMax = 32767; s.digMin = -32768; s.digMax = 32767;
        h.warnings.push('"' + s.label + '" 보정값을 읽을 수 없어 디지털 값을 그대로 표시합니다(µV 아님)');
      }
      // 단위를 µV로 맞춘다
      const u = s.unit.replace(/\s/g, '');
      const k = /^(uV|µV|μV)$/i.test(u) || u === '' ? 1 : /^mV$/.test(u) ? 1e3 : /^V$/.test(u) ? 1e6 : /^nV$/.test(u) ? 1e-3 : 0;
      if (k === 0) h.warnings.push('"' + s.label + '" 단위(' + s.unit + ')를 알 수 없어 µV로 간주합니다');
      else if (k !== 1) { s.scale *= k; s.physMin *= k; s.physMax *= k; s.unit = 'uV'; }
    }
    if (/^EDF\+D/i.test(h.reserved)) h.warnings.push('불연속 기록(EDF+D)입니다. 기록 중간의 공백이 표시되지 않고 이어 붙여집니다');
    h.samplesPerRecord = recOffset;
    h.recordBytes = recOffset * 2;

    const avail = Math.floor((fileSize - headerBytes) / h.recordBytes);
    if (h.nRecordsHeader > 0 && h.nRecordsHeader <= avail) h.nRecords = h.nRecordsHeader;
    else {
      h.nRecords = Math.max(0, avail);
      if (h.nRecordsHeader > avail) h.warnings.push('머리말의 레코드 수(' + h.nRecordsHeader + ')보다 실제 자료가 짧습니다(' + avail + ')');
    }
    if (!(h.recordDuration > 0)) {
      h.warnings.push('레코드 길이가 0으로 적혀 있어 1초로 가정했습니다');
      h.recordDuration = 1;
    }
    h.durationSec = h.nRecords * h.recordDuration;

    // 뇌파 채널 고르기: 주석 신호 제외, 레코드당 표본 수가 가장 많은 신호들
    const cand = h.signals.filter(s => !s.isAnnotation);
    const maxN = cand.reduce((m, s) => Math.max(m, s.nSamples), 0);
    h.eeg = cand.filter(s => s.nSamples === maxN);
    h.spr = maxN;                            // 채널의 레코드당 표본 수
    h.fs = maxN / h.recordDuration;          // 표본 추출 속도(Hz)
    return h;
  }

  /* 레코드 여러 개가 담긴 버퍼에서 채널별 디지털 값(Int16)을 꺼낸다 */
  function decodeRecords(buf, h, nRecs) {
    const all = new Int16Array(buf, 0, Math.floor(buf.byteLength / 2));
    const out = [];
    for (const s of h.eeg) {
      const a = new Int16Array(nRecs * s.nSamples);
      for (let r = 0; r < nRecs; r++) {
        const p = r * h.samplesPerRecord + s.sampleOffset;
        a.set(all.subarray(p, p + s.nSamples), r * s.nSamples);
      }
      out.push(a);
    }
    return out;
  }

  /* 디지털 값 → 물리 단위(µV), 잘림(범위 끝에 닿은 표본) 표시 */
  function toPhysical(dig, sig) {
    const n = dig.length;
    const x = new Float32Array(n);
    const clip = new Uint8Array(n);
    const lo = Math.min(sig.digMin, sig.digMax), hi = Math.max(sig.digMin, sig.digMax);
    for (let i = 0; i < n; i++) {
      const d = dig[i];
      x[i] = (d - sig.digMin) * sig.scale + sig.physMin;
      if (d <= lo || d >= hi) clip[i] = 1;
    }
    return { x: x, clip: clip };
  }

  /* 시험·데모용: 채널 자료로 EDF 파일(ArrayBuffer)을 만든다 */
  function buildEDF(opt) {
    const ns = opt.signals.length;
    const spr = opt.samplesPerRecord;
    const nRec = Math.floor(opt.signals[0].data.length / spr);
    const headerBytes = 256 + ns * 256;
    const buf = new ArrayBuffer(headerBytes + nRec * ns * spr * 2);
    const u8 = new Uint8Array(buf);
    u8.fill(32, 0, headerBytes);
    function put(off, len, str) {
      str = String(str);
      for (let i = 0; i < len && i < str.length; i++) u8[off + i] = str.charCodeAt(i) & 0x7f;
    }
    const d = new Date(opt.startMs);
    const p2 = n => String(n).padStart(2, '0');
    put(0, 8, '0');
    put(8, 80, opt.patient || 'X X X X');
    put(88, 80, opt.recording || 'Startdate X X X X');
    put(168, 8, p2(d.getDate()) + '.' + p2(d.getMonth() + 1) + '.' + p2(d.getFullYear() % 100));
    put(176, 8, p2(d.getHours()) + '.' + p2(d.getMinutes()) + '.' + p2(d.getSeconds()));
    put(184, 8, headerBytes);
    put(236, 8, nRec);
    put(244, 8, String(opt.recordDuration).slice(0, 8));
    put(252, 4, ns);
    const widths = [16, 80, 8, 8, 8, 8, 8, 80, 8, 32];
    let off = 256;
    for (let f = 0; f < widths.length; f++) {
      for (let i = 0; i < ns; i++) {
        const s = opt.signals[i];
        const v = [s.label, '', 'uV', s.physMin, s.physMax, -32768, 32767, '', spr, ''][f];
        put(off, widths[f], String(v).slice(0, widths[f]));
        off += widths[f];
      }
    }
    const out = new Int16Array(buf, headerBytes);
    for (let i = 0; i < ns; i++) {
      const s = opt.signals[i];
      const k = 65535 / (s.physMax - s.physMin);
      for (let r = 0; r < nRec; r++) {
        const base = (r * ns + i) * spr;
        for (let j = 0; j < spr; j++) {
          let dv = Math.round((s.data[r * spr + j] - s.physMin) * k) - 32768;
          out[base + j] = dv < -32768 ? -32768 : dv > 32767 ? 32767 : dv;
        }
      }
    }
    return buf;
  }

  const api = { parseHeader: parseHeader, decodeRecords: decodeRecords, toPhysical: toPhysical, buildEDF: buildEDF };
  root.EDF = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
