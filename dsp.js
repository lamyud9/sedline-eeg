/* 신호 처리: FFT, Welch 스펙트럼, 구간별 qEEG 지표, 표시용 필터 */
(function (root) {
  'use strict';

  /* ---------- FFT (2의 거듭제곱 길이) ---------- */
  function makeFFT(N) {
    const bits = Math.round(Math.log2(N));
    if ((1 << bits) !== N) throw new Error('FFT 길이는 2의 거듭제곱이어야 합니다');
    const rev = new Uint32Array(N);
    for (let i = 0; i < N; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      rev[i] = r;
    }
    const cos = new Float64Array(N / 2), sin = new Float64Array(N / 2);
    for (let i = 0; i < N / 2; i++) {
      cos[i] = Math.cos(2 * Math.PI * i / N);
      sin[i] = Math.sin(2 * Math.PI * i / N);
    }
    return function (re, im) {
      for (let i = 0; i < N; i++) {
        const j = rev[i];
        if (j > i) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      for (let size = 2; size <= N; size <<= 1) {
        const half = size >> 1, step = N / size;
        for (let s = 0; s < N; s += size) {
          for (let k = 0; k < half; k++) {
            const c = cos[k * step], sn = sin[k * step];
            const a = s + k, b = a + half;
            const tr = re[b] * c + im[b] * sn;
            const ti = im[b] * c - re[b] * sn;
            re[b] = re[a] - tr; im[b] = im[a] - ti;
            re[a] += tr; im[a] += ti;
          }
        }
      }
    };
  }

  /* 표본 속도에 맞는 FFT 길이: 약 3초 이하의 가장 큰 2의 거듭제곱 */
  function chooseN(fs) {
    let N = 64;
    while (N * 2 <= fs * 3) N *= 2;
    return N;
  }

  const welchCache = {};
  function welchSetup(N) {
    if (welchCache[N]) return welchCache[N];
    const win = new Float64Array(N);
    let pow = 0;
    for (let i = 0; i < N; i++) {
      win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
      pow += win[i] * win[i];
    }
    return (welchCache[N] = { N: N, win: win, pow: pow, fft: makeFFT(N), re: new Float64Array(N), im: new Float64Array(N) });
  }

  /* x[start..end) 의 단측 파워 스펙트럼 밀도(µV²/Hz)를 out[0..N/2]에 쓴다.
     Hann 창, 50% 겹침, 구간마다 평균 제거. 반환값: 평균에 쓴 구간 수 */
  function welch(x, start, end, fs, N, out) {
    const w = welchSetup(N), re = w.re, im = w.im, win = w.win;
    const half = N >> 1;
    out.fill(0);
    let k = 0;
    for (let s = start; s + N <= end; s += half) {
      let mean = 0;
      for (let i = 0; i < N; i++) mean += x[s + i];
      mean /= N;
      for (let i = 0; i < N; i++) { re[i] = (x[s + i] - mean) * win[i]; im[i] = 0; }
      w.fft(re, im);
      for (let j = 0; j <= half; j++) out[j] += re[j] * re[j] + im[j] * im[j];
      k++;
    }
    if (!k) return 0;
    const sc = 1 / (fs * w.pow * k);
    for (let j = 0; j <= half; j++) out[j] *= (j === 0 || j === half) ? sc : 2 * sc;
    return k;
  }

  /* ---------- DSA 저장 형식 ---------- */
  const GRID = { fMax: 40, df: 0.5, n: 81 };        // 0~40 Hz, 0.5 Hz 간격
  const DB_MIN = -40, DB_STEP = 0.4;                // 1바이트 양자화: 0 = 자료 없음
  function dbToByte(db) {
    const q = Math.round((db - DB_MIN) / DB_STEP) + 1;
    return q < 1 ? 1 : q > 255 ? 255 : q;
  }
  function byteToDb(b) { return (b - 1) * DB_STEP + DB_MIN; }

  function bandPower(psd, dfN, lo, hi) {
    let s = 0;
    const j0 = Math.ceil(lo / dfN), j1 = Math.min(psd.length - 1, Math.ceil(hi / dfN) - 1);
    for (let j = j0; j <= j1; j++) s += psd[j];
    return s * dfN;
  }

  const METRICS = ['total', 'delta', 'theta', 'alpha', 'beta', 'sef', 'clip', 'sr'];

  /* 한 채널의 연속 자료를 binSec 초 구간으로 나눠 스펙트럼과 지표를 구한다.
     x: µV, clip: 잘림 표시(0/1). 반환: { nBins, spec(Uint8 nBins×81), total, delta, …, sr } */
  function analyzeChannel(x, clip, fs, binSec) {
    const N = chooseN(fs), half = N >> 1, dfN = fs / N;
    const nBins = Math.floor(x.length / (binSec * fs) + 1e-9) + 1;   // 마지막은 부분 구간
    const res = { nBins: nBins, spec: new Uint8Array(nBins * GRID.n) };
    for (const m of METRICS) res[m] = new Float32Array(nBins).fill(NaN);
    res.cov = new Float32Array(nBins);              // 구간이 채워진 비율(0 = 분석 안 함)
    const psd = new Float64Array(half + 1);
    const fTop = Math.min(30, fs / 2 - dfN);
    const subLen = Math.max(4, Math.round(0.5 * fs));
    for (let b = 0; b < nBins; b++) {
      const s0 = Math.round(b * binSec * fs);
      const s1 = Math.min(x.length, Math.round((b + 1) * binSec * fs));
      if (s1 - s0 < N) continue;
      // 잘림 비율
      let nc = 0;
      for (let i = s0; i < s1; i++) nc += clip[i];
      res.clip[b] = nc / (s1 - s0);
      // 억제비(근사): 0.5초 창의 최대-최소가 10 µV 미만인 창의 비율. 잘린 창은 억제로 치지 않는다
      let nw = 0, ns = 0;
      for (let s = s0; s + subLen <= s1; s += subLen) {
        let mn = Infinity, mx = -Infinity, c = 0;
        for (let i = s; i < s + subLen; i++) {
          const v = x[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
          c += clip[i];
        }
        if (!(mx - mn >= 0)) continue;                // 값이 없는 창(NaN)은 세지 않는다
        nw++;
        if (c === 0 && mx - mn < 10) ns++;
      }
      res.sr[b] = nw ? ns / nw : NaN;
      res.cov[b] = (s1 - s0) / (binSec * fs);
      // 스펙트럼
      if (!welch(x, s0, s1, fs, N, psd)) continue;
      const o = b * GRID.n;
      for (let g = 0; g < GRID.n; g++) {
        const pos = g * GRID.df / dfN;
        const j = Math.floor(pos);
        if (j >= half) break;                         // 나이퀴스트 위는 자료 없음(0)
        const p = psd[j] + (psd[j + 1] - psd[j]) * (pos - j);
        res.spec[o + g] = dbToByte(10 * Math.log10(p > 1e-12 ? p : 1e-12));
      }
      res.delta[b] = bandPower(psd, dfN, 0.5, 4);
      res.theta[b] = bandPower(psd, dfN, 4, 8);
      res.alpha[b] = bandPower(psd, dfN, 8, 13);
      res.beta[b] = bandPower(psd, dfN, 13, fTop);
      const tot = bandPower(psd, dfN, 0.5, fTop);
      res.total[b] = tot;
      // SEF95: 0.5~30 Hz 파워의 95%가 이 주파수 아래에 있다
      let acc = 0, sef = NaN;
      const j0 = Math.ceil(0.5 / dfN), j1 = Math.min(half, Math.ceil(fTop / dfN) - 1);
      if (tot > 0) {
        for (let j = j0; j <= j1; j++) {
          acc += psd[j] * dfN;
          if (acc >= 0.95 * tot) { sef = j * dfN; break; }
        }
      }
      res.sef[b] = sef;
    }
    return res;
  }

  /* ---------- 표시용 2차 필터(RBJ 쌍이차) ---------- */
  function biquad(type, f0, fs, Q) {
    const w0 = 2 * Math.PI * f0 / fs, c = Math.cos(w0), al = Math.sin(w0) / (2 * Q);
    let b0, b1, b2;
    if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
    else if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
    else { b0 = 1; b1 = -2 * c; b2 = 1; }             // notch
    const a0 = 1 + al;
    return [b0 / a0, b1 / a0, b2 / a0, -2 * c / a0, (1 - al) / a0];
  }
  function applyBiquad(x, k) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      const y = k[0] * v + k[1] * x1 + k[2] * x2 - k[3] * y1 - k[4] * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = y;
      x[i] = y;
    }
  }
  /* 평균을 뺀 뒤 고역·저역·교류 잡음 필터를 차례로 적용(제자리 수정) */
  function displayFilter(x, fs, hp, lp, notch) {
    let m = 0;
    for (let i = 0; i < x.length; i++) m += x[i];
    m /= x.length || 1;
    for (let i = 0; i < x.length; i++) x[i] -= m;
    if (hp > 0) applyBiquad(x, biquad('hp', hp, fs, Math.SQRT1_2));
    if (lp > 0 && lp < fs / 2 * 0.95) applyBiquad(x, biquad('lp', lp, fs, Math.SQRT1_2));
    if (notch > 0 && notch < fs / 2 * 0.95) applyBiquad(x, biquad('notch', notch, fs, 20));
  }

  /* DSA 색: Turbo 색상표(다항식 근사) */
  function turboLUT() {
    const lut = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const x = i / 255;
      const r = 0.13572138 + x * (4.61539260 + x * (-42.66032258 + x * (132.13108234 + x * (-152.94239396 + x * 59.28637943))));
      const g = 0.09140261 + x * (2.19418839 + x * (4.84296658 + x * (-14.18503333 + x * (4.27729857 + x * 2.82956604))));
      const b = 0.10667330 + x * (12.64194608 + x * (-60.58204836 + x * (110.36276771 + x * (-89.90310912 + x * 27.34824973))));
      lut[i * 3] = Math.max(0, Math.min(255, Math.round(r * 255)));
      lut[i * 3 + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
      lut[i * 3 + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
    }
    return lut;
  }

  const api = {
    makeFFT: makeFFT, chooseN: chooseN, welch: welch, analyzeChannel: analyzeChannel,
    GRID: GRID, METRICS: METRICS, dbToByte: dbToByte, byteToDb: byteToDb,
    displayFilter: displayFilter, turboLUT: turboLUT
  };
  root.DSP = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
