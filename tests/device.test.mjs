import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const script = html.match(/<script id="device-auth">([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "Missing script #device-auth");
const create = runInNewContext(script + "\ncreateDeviceAuth", {
  TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, setTimeout, clearTimeout
});
const token = "mock-credential-for-device-test";
const id = webcrypto.randomUUID();

// Mimic the IndexedDB request/transaction boundary, including cloning CryptoKeys.
function fixture() {
  const records = new Map();
  let initialized = false;
  const db = {
    objectStoreNames: { contains: () => initialized },
    createObjectStore() { initialized = true; },
    close() {},
    transaction() {
      const tx = { objectStore: () => store };
      function request(action) {
        const req = {};
        queueMicrotask(() => {
          req.result = action();
          req.onsuccess?.({ target: req });
        });
        return req;
      }
      const store = {
        put: (value, key) => request(() => { records.set(key, structuredClone(value)); return key; }),
        get: key => request(() => structuredClone(records.get(key))),
        delete: key => request(() => { records.delete(key); }),
        clear: () => request(() => records.clear())
      };
      setImmediate(() => tx.oncomplete?.({ target: tx }));
      return tx;
    }
  };
  const indexedDB = {
    open() {
      const req = { result: db };
      queueMicrotask(() => {
        if (!initialized) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    }
  };
  return { records, reopen: () => create(indexedDB, webcrypto) };
}

test("重新打开可恢复本机授权，记录中没有明文令牌，密钥不可导出", async () => {
  const { records, reopen } = fixture();
  await reopen().save(id, token);
  assert.equal(await reopen().load(id), token);
  assert.equal(records.size, 1);
  const record = records.get(id);
  const { key } = record;
  assert.equal(key.algorithm.name, "AES-GCM");
  assert.equal(key.extractable, false);
  await assert.rejects(webcrypto.subtle.exportKey("raw", key));
  assert.ok(!JSON.stringify([...records]).includes(token));
  for (const value of Object.values(record)) {
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
      assert.ok(!Buffer.from(value).includes(token));
  }
});

test("授权记录绑定到本次编号，断开后重开也无法恢复", async () => {
  const { records, reopen } = fixture();
  const other = webcrypto.randomUUID();
  await reopen().save(id, token);
  assert.ok(!await reopen().load(other));
  records.set(other, structuredClone(records.get(id)));
  await assert.rejects(reopen().load(other), { name: "OperationError" });
  await reopen().remove(other);
  assert.equal(await reopen().load(id), token);
  await reopen().remove(id);
  assert.ok(!await reopen().load(id));
});

test("密文被改动时不能恢复令牌", async () => {
  const { records, reopen } = fixture();
  await reopen().save(id, token);
  const bytes = new Uint8Array(records.get(id).ciphertext);
  bytes[0] ^= 1;
  await assert.rejects(reopen().load(id), { name: "OperationError" });
});

test("浏览器禁用存储时无法记住授权", async () => {
  const blocked = { open() {
    const req = { error: new Error("storage blocked") };
    queueMicrotask(() => req.onerror?.({ target: req }));
    return req;
  } };
  await assert.rejects(create(blocked, webcrypto).save(id, token));
});
