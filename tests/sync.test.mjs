import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { compileFunction } from "node:vm";
import { build } from "esbuild";

class TFile {
  constructor(path) {
    this.path = path;
    this.extension = path.split(".").at(-1);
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
  electron: { remote: { net: { fetch } } },
};
const module = { exports: {} };
compileFunction(bundle.text, ["module", "require"])(module, name => {
  if (name === "electron") assert(modules.obsidian.Platform.isDesktopApp);
  return modules[name];
});
const { sync, WebDav } = module.exports;

const bytes = value => new TextEncoder().encode(value).buffer;
const hash = value => createHash("sha256").update(value).digest("hex");
const active = () => {};

function local(contents, views = []) {
  const files = new Map(Object.keys(contents).map(path => [path, new TFile(path)]));
  return {
    vault: {
      configDir: ".obsidian",
      getAllLoadedFiles: () => [...files.values()],
      getFileByPath: path => files.get(path),
      readBinary: async file => bytes(contents[file.path]),
      adapter: { exists: async path => files.has(path) },
      async createBinary(path, data) {
        contents[path] = new TextDecoder().decode(data);
        files.set(path, new TFile(path));
      },
      async process(file, update) {
        contents[file.path] = update(contents[file.path]);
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

  await assert.rejects(dav.put("note.md", bytes("note")), /网络请求失败|重定向/);
  assert.equal(redirected, false);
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
