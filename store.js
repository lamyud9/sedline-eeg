/* 기기 안 저장소(IndexedDB): 마지막으로 본 기록과 폴더 위치를 기억한다. 어디로도 전송하지 않는다 */
const Store = (function () {
  'use strict';
  const DB = 'sedline-eeg', VER = 1;
  let dbp = null;

  function open() {
    if (!dbp) {
      dbp = new Promise((res, rej) => {
        if (!('indexedDB' in self)) { rej(new Error('이 브라우저는 저장소를 지원하지 않습니다')); return; }
        const r = indexedDB.open(DB, VER);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
          if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      dbp.catch(() => { dbp = null; });
    }
    return dbp;
  }

  function run(store, mode, fn) {
    return open().then(db => new Promise((res, rej) => {
      const tx = db.transaction(store, mode);
      let out;
      const rq = fn(tx.objectStore(store));
      if (rq) rq.onsuccess = () => { out = rq.result; };
      tx.oncomplete = () => res(out);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('저장이 중단되었습니다'));
    }));
  }

  return {
    get: key => run('kv', 'readonly', s => s.get(key)),
    set: (key, val) => run('kv', 'readwrite', s => s.put(val, key)),
    del: key => run('kv', 'readwrite', s => s.delete(key)),
    putFile: (name, blob) => run('files', 'readwrite', s => s.put(blob, name)),
    getFile: name => run('files', 'readonly', s => s.get(name)),
    delFile: name => run('files', 'readwrite', s => s.delete(name)),
    fileKeys: () => run('files', 'readonly', s => s.getAllKeys()),
    clearFiles: () => run('files', 'readwrite', s => s.clear())
  };
})();
