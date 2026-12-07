/* 데모 자료: SedLine EDF와 비슷한 가상 뇌파 파일을 브라우저 안에서 만든다(실제 환자 자료 아님) */
(function (root) {
  'use strict';

  function rng(seed) {
    let a = seed >>> 0;
    const u = function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return function gauss() {
      return Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
    };
  }

  const SPR = 178, REC_DUR = 0.999135, FS = SPR / REC_DUR;   // 178.154 Hz (30 mm/s 설정에 해당)
  // 화면 진폭 5 µV/mm 설정에서 보고된 채널별 물리 범위(영점이 범위 가운데에 놓인다)
  const CH = [
    { label: 'L1', physMin: -218.3, physMax: 32.5, right: false },
    { label: 'R1', physMin: -155.8, physMax: 95.0, right: true },
    { label: 'L2', physMin: -93.3, physMax: 157.5, right: false },
    { label: 'R2', physMin: -30.8, physMax: 220.0, right: true }
  ];
  const SEIZURES = [[12 * 60, 90], [47 * 60, 120], [100 * 60, 60]];   // [시작 초, 길이 초] (기록 시작 기준)

  function makeFile(startMs, t0Sec, durSec, seed) {
    const n = Math.floor(durSec / REC_DUR) * SPR;
    const g = rng(seed);
    const data = CH.map(() => new Float32Array(n));
    const st = CH.map(() => ({ a: 0, b: 0 }));
    let ca = 0, cb = 0;
    for (let i = 0; i < n; i++) {
      const t = t0Sec + i / FS;
      // 공통 배경(느린 성분 + 빠른 성분) + 알파
      ca = 0.985 * ca + g() * 2.2;
      cb = 0.80 * cb + g() * 2.0;
      let common = ca + cb + 7 * Math.sin(2 * Math.PI * 10 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 0.07 * t));
      let gain = 1;
      // 60~80분: 돌발파 억제(8초마다 2초 돌발파)
      if (t >= 3600 && t < 4800) gain = (t % 8) < 2 ? 2.2 : 0.04;
      // 발작: 3.5 → 1.5 Hz로 느려지며 커지는 극서파(전 채널)
      let sz = 0;
      for (const s of SEIZURES) {
        if (t >= s[0] && t < s[0] + s[1]) {
          const p = (t - s[0]) / s[1];
          const ph = 2 * Math.PI * (3.5 * (t - s[0]) - (2.0 / s[1]) * (t - s[0]) * (t - s[0]) / 2);
          const amp = 120 + 180 * p;
          sz = amp * (Math.sin(ph) + 0.5 * Math.sin(2 * ph + 0.6) + 0.25 * Math.sin(3 * ph + 1.1)) / 1.4;
        }
      }
      for (let c = 0; c < 4; c++) {
        const s = st[c];
        s.a = 0.97 * s.a + g() * 1.2;
        s.b = 0.6 * s.b + g() * 1.5;
        let v = (common + s.a + s.b) * gain + sz * (c < 2 ? 1 : 0.8);
        // 85~95분: 오른쪽 감쇠(좌우 비대칭)
        if (CH[c].right && t >= 5100 && t < 5700) v *= 0.4;
        const mid = (CH[c].physMin + CH[c].physMax) / 2;
        data[c][i] = v + mid;
      }
    }
    const buf = root.EDF.buildEDF({
      startMs: startMs, recordDuration: REC_DUR, samplesPerRecord: SPR,
      patient: 'DEMO X X X', recording: 'Startdate X X X DEMO',
      signals: CH.map((c, k) => ({ label: c.label, physMin: c.physMin, physMax: c.physMax, data: data[k] }))
    });
    const d = new Date(startMs), p2 = v => String(v).padStart(2, '0');
    const name = 'DEMO_' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' +
      p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()) + '.edf';
    return { name: name, buffer: buf };
  }

  /* 30분 파일 4개. 세 번째와 네 번째 사이에 6분 공백 */
  function makeDemo() {
    const base = new Date(2026, 11, 7, 22, 0, 0).getTime();
    const starts = [0, 1800, 3600, 5760];
    return starts.map((s, i) => makeFile(base + s * 1000, s, i === 3 ? 1440 : 1800, 1234 + i));
  }

  root.Demo = { makeDemo: makeDemo, FS: FS };
})(typeof self !== 'undefined' ? self : globalThis);
