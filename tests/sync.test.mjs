import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, request } from "node:http";
import test from "node:test";
import { compileFunction } from "node:vm";
import { build } from "esbuild";

class TFile {
  constructor(path, size) {
    this.path = path;
    this.extension = path.split(".").at(-1);
    this.stat = { size, mtime: 1000, ctime: 1000 };
  }
}

class TFolder {}
class TextFileView {}

const { outputFiles: [bundle] } = await build({
  stdin: { contents: 'export * from "./src/sync"; export { WebDav } from "./src/webdav";', resolveDir: process.cwd() },
  bundle: true,
  format: "cjs",
  external: ["obsidian", "electron"],
  write: false,
});

const modules = {
  obsidian: { TFile, TFolder, TextFileView, Platform: { isDesktopApp: true } },
  electron: { remote: { net: {
    request(options) {
      assert.equal(options.redirect, "error");
      return request(options.url, options);
    },
  } } },
};
const module = { exports: {} };
compileFunction(bundle.text, ["module", "require"])(module, name => {
  if (name === "electron") assert(modules.obsidian.Platform.isDesktopApp);
  return modules[name];
});
const { sync, LocalChanges, preview, WebDav } = module.exports;

const bytes = value => new TextEncoder().encode(value).buffer;
const hash = value => createHash("sha256").update(value).digest("hex");
const active = () => {};

function local(contents, views = []) {
  const files = new Map(Object.entries(contents).map(([path, content]) => [path, new TFile(path, bytes(content).byteLength)]));
  return {
    vault: {
      configDir: ".obsidian",
      getAllLoadedFiles: () => [...files.values()],
      getFileByPath: path => files.get(path),
      readBinary: async file => bytes(contents[file.path]),
      adapter: { exists: async path => files.has(path) },
      async createBinary(path, data) {
        contents[path] = new TextDecoder().decode(data);
        files.set(path, new TFile(path, data.byteLength));
      },
      async process(file, update) {
        contents[file.path] = update(contents[file.path]);
        file.stat.size = bytes(contents[file.path]).byteLength;
      },
    },
    workspace: { iterateAllLeaves: callback => views.forEach(view => callback({ view })) },
  };
}

function remote(contents) {
  return {
    list: async () => Object.keys(contents).map(path => ({ path, folder: false })),
    get: async path => ({ bytes: bytes(contents[path]) }),
    verifyWrites: async () => {},
  };
}

test("an unsaved editor prevents remote overwrite and baseline advance", async () => {
  const contents = { "note.md": "base" };
  const editor = Object.assign(new TextFileView(), { data: "base", getViewData: () => "unsaved edit" });
  const app = local(contents, [editor]);
  editor.file = app.vault.getFileByPath("note.md");
  const previous = { "note.md": { hash: hash("base") } };

  const result = await sync(app, remote({ "note.md": "remote edit" }), previous, active);

  assert.equal(contents["note.md"], "base");
  assert.deepEqual(result.baseline["note.md"], previous["note.md"]);
  assert.match(result.errors.join("\n"), /尚未保存/);
});

test("case collisions and unsupported names leave other paths and their baselines usable", async () => {
  const contents = { "Note.md": "local", "CON.md": "local only" };
  const previous = { "CON.md": { hash: hash("base") } };
  const result = await sync(local(contents), remote({ "note.md": "remote", "ok.md": "new" }), previous, active);

  assert.equal(result.errors.length, 2);
  assert.equal(result.downloaded, 1);
  assert.deepEqual(contents, { "Note.md": "local", "CON.md": "local only", "ok.md": "new" });
  assert.deepEqual(result.baseline["CON.md"], previous["CON.md"]);
  assert.equal(result.baseline["ok.md"].hash, hash("new"));
});

test("one same-size edit in a large vault reads only the dirty file without remote ETags", async () => {
  const path = "练习 📚.md";
  const original = "状态：通过";
  const edited = "状态：拒绝";
  const contents = Object.fromEntries([...Array.from({ length: 1500 }, (_, index) => `附件 ${index}.bin`), path]
    .map(name => [name, original]));
  const app = local(contents);
  const changes = new LocalChanges();
  const baseline = Object.fromEntries(app.vault.getAllLoadedFiles().map(file =>
    [file.path, { hash: hash(original), mtime: 3000, size: file.stat.size, local: { ...file.stat } }]));
  contents[path] = edited;
  changes.mark(app.vault.getFileByPath(path));
  const localReads = [];
  const uploads = [];
  const originalRead = app.vault.readBinary;
  app.vault.readBinary = async file => {
    localReads.push(file.path);
    return originalRead(file);
  };
  const server = {
    list: async () => Object.keys(contents).map(path => ({ path, mtime: 3000, size: bytes(original).byteLength, folder: false })),
    verifyWrites: async () => {},
    get: async path => { throw new Error("Unexpected remote download " + path); },
    async put(name, content, _existing, beforeWrite) {
      beforeWrite();
      uploads.push([name, new TextDecoder().decode(content)]);
      return { mtime: 4000, size: content.byteLength };
    },
  };

  const result = await sync(app, server, baseline, active, { changes });

  assert.deepEqual(result.errors, []);
  assert.deepEqual(localReads, [path]);
  assert.deepEqual(uploads, [[path, edited]]);
  assert.equal(result.baseline[path].hash, hash(edited));
  changes.acknowledge(result.checked);
  assert.equal(changes.revision(app.vault.getFileByPath(path)), undefined);

  const retry = await sync(app, { ...server, list: async () => (await server.list()).map(entry =>
    entry.path === path ? { ...entry, mtime: 4000 } : entry) }, result.baseline, active, { changes });
  assert.equal(retry.baseline, result.baseline);
  assert.deepEqual(localReads, [path]);
});

test("matching timestamps across devices still surface a UTF-8 conflict", async () => {
  const path = "计划 #1.md";
  const localText = "\uFEFF本地改动\r\n";
  const remoteText = "\uFEFF远端改动\r\n";
  const app = local({ [path]: localText });
  const file = app.vault.getFileByPath(path);
  file.stat.mtime = 4000;
  const previous = {
    [path]: { hash: hash("\uFEFF同步版本\r\n"), mtime: 3000, size: file.stat.size, local: { ...file.stat, mtime: 2000 } },
  };
  const server = {
    ...remote({ [path]: remoteText }),
    list: async () => [{ path, folder: false, mtime: 4000, size: file.stat.size }],
  };
  const result = await sync(app, server, previous, active);
  assert.deepEqual(result.errors, []);
  assert.equal(result.baseline, previous);
  assert.equal(result.conflicts.length, 1);
  assert.deepEqual(await preview(app, server, result.conflicts[0]), { local: localText, remote: remoteText });
});

test("incomplete remote enumeration does not schedule a deletion or write anything", async () => {
  const previous = { "预算.md": { hash: hash("预算") } };
  const server = {
    async list(folder) {
      if (folder) throw new Error("Project listing timed out");
      return [{ path: "项目", folder: true }];
    },
  };
  await assert.rejects(sync(local({ "预算.md": "预算" }), server, previous, active), /timed out/);
});

test("full verification detects an equal-size remote edit hidden by an unchanged timestamp", async () => {
  const path = "状态.md";
  const old = "通过";
  const edited = "拒绝";
  const contents = { [path]: old };
  const app = local(contents);
  const file = app.vault.getFileByPath(path);
  const previous = { [path]: { hash: hash(old), size: file.stat.size, mtime: 3000, local: { ...file.stat } } };
  const server = {
    ...remote({ [path]: edited }),
    list: async () => [{ path, folder: false, mtime: 3000, size: file.stat.size }],
  };
  assert.equal((await sync(app, server, previous, active)).downloaded, 0);
  const checked = await sync(app, server, previous, active, { full: true });
  assert.deepEqual(checked.errors, []);
  assert.equal(checked.downloaded, 1);
  assert.equal(contents[path], edited);
});

test("a legacy baseline learns local and remote attributes without treating unchanged files as conflicts", async () => {
  const path = "旧版.md";
  const body = "同步基线";
  const app = local({ [path]: body });
  const file = app.vault.getFileByPath(path);
  const server = {
    verifyWrites: async () => {},
    get: async () => ({ bytes: bytes(body), mtime: 3000, size: file.stat.size }),
    list: async () => [{ path, folder: false, mtime: 3000, size: file.stat.size }],
  };
  const first = await sync(app, server, { [path]: { hash: hash(body) } }, active);
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.conflicts, []);
  assert.equal(first.baseline[path].mtime, 3000);
  assert.deepEqual(first.baseline[path].local, file.stat);
  const next = await sync(app, { ...server, async get() { throw new Error("Unexpected content read"); } },
    first.baseline, active);
  assert.deepEqual(next.errors, []);
  assert.equal(next.baseline, first.baseline);
});

test("WebDAV fails a redirect without forwarding credentials or payload", async t => {
  let redirected = false;
  const server = createServer((request, response) => {
    if (request.url === "/note.md") {
      response.writeHead(307, { Location: "/redirect-target" }).end();
    } else {
      redirected = true;
      response.writeHead(201).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const root = new URL(`http://127.0.0.1:${server.address().port}/`);
  const dav = new WebDav(root, "", "fixture", "placeholder", {}, false, active);

  await assert.rejects(dav.put("note.md", bytes("note")), /HTTP 307|网络请求失败|重定向/);
  assert.equal(redirected, false);
});

test("desktop WebDAV downloads binary data with a Unicode filename response header", async t => {
  const net = modules.electron.remote.net;
  const original = net.request;
  t.after(() => { net.request = original; });
  net.request = () => {
    const client = new EventEmitter();
    client.end = () => queueMicrotask(() => {
      const response = Object.assign(new EventEmitter(), {
        statusCode: 200,
        headers: { etag: '"version"', "content-disposition": 'inline; filename="练习.bin"' },
      });
      client.emit("response", response);
      response.emit("data", Uint8Array.of(0, 255));
      response.emit("data", Uint8Array.of(128, 1));
      response.emit("end");
    });
    return client;
  };

  const dav = new WebDav(new URL("http://127.0.0.1/"), "", "", "", {}, false, active);
  const file = await dav.get("练习.bin");
  assert.deepEqual(new Uint8Array(file.bytes), Uint8Array.of(0, 255, 128, 1));
  assert.equal(file.etag, '"version"');
});

test("a 304 without an ETag can confirm unchanged content without downloading the body", async t => {
  const methods = [];
  const server = createServer((req, res) => {
    methods.push(req.method);
    if (req.method === "HEAD") res.writeHead(200, { ETag: '"same"' }).end();
    else if (req.headers["if-none-match"] === '"same"') res.writeHead(304).end();
    else res.writeHead(200).end("unnecessary transfer");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const dav = new WebDav(new URL(`http://127.0.0.1:${server.address().port}/`), "", "", "", {}, false, active);

  assert.equal(await dav.getIfChanged("note.bin", '"same"'), undefined);
  assert.deepEqual(methods, ["GET", "HEAD"]);
});

test("mobile transport uses fetch and preserves binary content", async t => {
  const payload = Uint8Array.of(0, 255, 4);
  const server = createServer((request, response) => {
    const options = { ETag: '"version"' };
    if (request.url === "/redirect") {
      response.writeHead(307, { Location: "/note.bin" }).end();
    } else {
      response.writeHead(200, options).end(payload);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const platform = modules.obsidian.Platform;
  platform.isDesktopApp = false;
  t.after(() => { platform.isDesktopApp = true; });
  const dav = new WebDav(new URL(`http://127.0.0.1:${server.address().port}/`), "", "", "", {}, false, active);

  const file = await dav.get("note.bin");
  assert.deepEqual(new Uint8Array(file.bytes), payload);
  assert.equal(file.etag, '"version"');
  await assert.rejects(dav.get("redirect"), /请求失败|重定向/);
});
