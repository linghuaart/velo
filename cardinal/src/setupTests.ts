import '@testing-library/jest-dom';

class ResizeObserverStub implements ResizeObserver {
  callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }

  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

if (typeof window !== 'undefined' && !window.ResizeObserver) {
  window.ResizeObserver = ResizeObserverStub;
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = ResizeObserverStub;
}

// Node 25+ enables experimental webstorage without `--localstorage-file`, which leaves
// jsdom's `window.localStorage` without standard `Storage` methods. Install a lightweight
// in-memory Storage shim on `Storage.prototype` only when needed so `npm test` and
// `vi.spyOn(Storage.prototype, ...)` both work out of the box.
if (typeof window !== 'undefined') {
  const ls = window.localStorage as Partial<Storage> | undefined;
  if (!ls || typeof ls.getItem !== 'function' || typeof ls.clear !== 'function') {
    const stores = new WeakMap<object, Map<string, string>>();
    const getStore = (target: object): Map<string, string> => {
      let map = stores.get(target);
      if (!map) {
        map = new Map<string, string>();
        stores.set(target, map);
      }
      return map;
    };

    const proto = typeof Storage !== 'undefined' ? Storage.prototype : Object.prototype;
    Object.defineProperties(proto, {
      length: {
        configurable: true,
        get(this: object) {
          return getStore(this).size;
        },
      },
      clear: {
        configurable: true,
        writable: true,
        value(this: object) {
          getStore(this).clear();
        },
      },
      getItem: {
        configurable: true,
        writable: true,
        value(this: object, key: string) {
          const map = getStore(this);
          const k = String(key);
          return map.has(k) ? (map.get(k) ?? null) : null;
        },
      },
      key: {
        configurable: true,
        writable: true,
        value(this: object, index: number) {
          return Array.from(getStore(this).keys())[index] ?? null;
        },
      },
      removeItem: {
        configurable: true,
        writable: true,
        value(this: object, key: string) {
          getStore(this).delete(String(key));
        },
      },
      setItem: {
        configurable: true,
        writable: true,
        value(this: object, key: string, value: string) {
          getStore(this).set(String(key), String(value));
        },
      },
    });

    const fallback = Object.create(proto) as Storage;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      writable: true,
      value: fallback,
    });
  }
}
