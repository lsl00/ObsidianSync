import { Platform } from "obsidian";
import { desktopRequest, type DesktopNet, type HttpResponse } from "./desktop-http";

declare const require: (name: "electron") => { remote?: { net?: DesktopNet } };

const DAV = "DAV:";
const properties = '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getlastmodified/><d:getcontentlength/></d:prop></d:propfind>';

export interface RemoteFile {
  etag?: string;
  mtime?: number;
  size?: number;
}

export interface RemoteContent extends RemoteFile {
  bytes: ArrayBuffer;
}

interface RemoteEntry extends RemoteFile {
  path: string;
  folder: boolean;
}

export class Changed extends Error {}

export interface Capabilities {
  writes?: boolean;
  deletes?: boolean;
}

export function parts(path: string): string[] {
  return path.split("/").map(part => {
    if (!part || part === "." || part === ".." || /[\\/:*?"<>|\u0000-\u001f]/.test(part)
      || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) {
      throw new Error(`不支持的文件路径：${path}`);
    }
    return part;
  });
}

export function endpoint(value: string): URL {
  const url = new URL(value.trim());
  if ((url.protocol !== "https:" && url.protocol !== "http:")
    || url.username || url.password || url.search || url.hash) {
    throw new Error("请使用 HTTP 或 HTTPS 的 WebDAV 目录 URL。用户名和密码请在单独的设置项填写。");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/";
  return url;
}

export function storagePath(value: string): string {
  const path = value.trim().replace(/^\/+|\/+$/g, "");
  if (path) parts(path);
  return path;
}

function strong(value: string | null | undefined): string | undefined {
  const tag = value?.trim();
  return tag && /^"[^"\u0000-\u0020\u007f]*"$/.test(tag) ? tag : undefined;
}

function mtime(value: string | null | undefined): number | undefined {
  const time = Date.parse(value?.trim() ?? "");
  return Number.isFinite(time) ? time : undefined;
}

function size(value: string | null | undefined): number | undefined {
  const length = value?.trim();
  if (!length || !/^\d+$/.test(length)) return;
  const bytes = Number(length);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

export function sameRemoteMetadata(current: RemoteFile, previous: RemoteFile): boolean {
  if (current.etag && previous.etag) return current.etag === previous.etag;
  return current.mtime !== undefined && current.size !== undefined
    && current.mtime === previous.mtime && current.size === previous.size;
}

function child(node: Element, name: string): Element | undefined {
  return Array.from(node.children).find(element => element.namespaceURI === DAV && element.localName === name);
}

function status(node: Element): number {
  const line = child(node, "status")?.textContent?.trim() ?? "";
  return Number(/^HTTP\/\S+\s+(\d{3})(?:\s|$)/.exec(line)?.[1]);
}

export class WebDav {
  private readonly net = Platform.isDesktopApp ? require("electron").remote?.net : undefined;
  private readonly authorization: Record<string, string>;
  private readonly folders = new Map<string, Promise<void>>();
  private writes?: Promise<void>;
  private deletes?: Promise<void>;
  private readonly root: URL;

  constructor(private readonly server: URL, private readonly remotePath: string, username: string, password: string,
    private readonly capabilities: Capabilities, readonly requireConditionalWrites: boolean, private readonly active: () => void) {
    const credentials = new TextEncoder().encode(username + ":" + password);
    this.authorization = username || password
      ? { Authorization: "Basic " + btoa(Array.from(credentials, byte => String.fromCharCode(byte)).join("")) }
      : {};
    this.root = new URL(this.url(remotePath, true, server));
  }

  get rootUrl(): string {
    return this.root.href;
  }

  private hrefParts(pathname: string): string[] {
    const path = pathname.replace(/^\/|\/$/g, "");
    return path ? path.split("/").map(decodeURIComponent) : [];
  }

  private url(path: string, folder: boolean, base: URL): string {
    if (!path) return base.href;
    return base.href + parts(path).map(encodeURIComponent).join("/") + (folder ? "/" : "");
  }

  private async request(method: string, path: string, headers: Record<string, string> = {},
    body?: string | ArrayBuffer, folder = false, base = this.root): Promise<HttpResponse> {
    const net = this.net;
    if (Platform.isDesktopApp && !net?.request) {
      throw new Error("当前 Obsidian 安装程序不支持 WebDAV 的安全网络请求，请更新桌面安装程序。");
    }
    try {
      const url = this.url(path, folder, base);
      const requestHeaders = { ...this.authorization, ...headers };
      if (net) return await desktopRequest(net, url, method, requestHeaders, body);
      const response = await fetch(url, {
        method, headers: requestHeaders, body,
        cache: "no-store", credentials: "omit", redirect: "error",
      });
      return {
        status: response.status, etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"), contentLength: response.headers.get("content-length"),
        text: () => response.text(), arrayBuffer: () => response.arrayBuffer(),
      };
    } catch (error) {
      if (error instanceof Error && /redirect/i.test(error.message)) {
        throw new Error(`WebDAV ${method} 遇到重定向（${path || "根目录"}），请填写最终的 WebDAV 地址。`);
      }
      if (!Platform.isDesktopApp) {
        throw new Error(`WebDAV ${method} 请求失败（${path || "根目录"}）。请检查网络、最终 URL 和服务器的 CORS 设置。`);
      }
      throw new Error(`WebDAV ${method} 网络请求失败（${path || "根目录"}）`);
    }
  }

  private expect(response: HttpResponse, allowed: number[], operation: string, path: string): void {
    if (allowed.includes(response.status)) return;
    if (response.status === 412 || response.status === 404) {
      throw new Changed(`远端状态已改变（${operation} ${path || "根目录"}，HTTP ${response.status}）`);
    }
    throw new Error(`WebDAV ${operation} 失败（${path || "根目录"}，HTTP ${response.status}）`);
  }

  async list(folder: string): Promise<RemoteEntry[]> {
    let response = await this.find(folder, "1");
    if (!folder && this.remotePath && response.status === 404) {
      await this.createStorage();
      response = await this.find(folder, "1");
    }
    const entries = await this.readListing(response, folder, this.root);
    this.folders.set(folder, Promise.resolve());
    return entries;
  }

  private find(path: string, depth: "0" | "1", base = this.root, folder = true): Promise<HttpResponse> {
    return this.request("PROPFIND", path, { Depth: depth, "Content-Type": "application/xml" }, properties, folder, base);
  }

  private async readListing(response: HttpResponse, folder: string, base: URL): Promise<RemoteEntry[]> {
    const entries = await this.readEntries(response, folder, base);
    if (!entries.get(folder)?.folder) throw new Error(`WebDAV 响应缺少被查询的目录（${folder || "根目录"}）。`);
    entries.delete(folder);
    return [...entries.values()];
  }

  private async readEntries(response: HttpResponse, requested: string, base: URL): Promise<Map<string, RemoteEntry>> {
    this.expect(response, [207], "PROPFIND", requested);
    const xml = new DOMParser().parseFromString(await response.text(), "application/xml");
    const root = xml.documentElement;
    if (xml.doctype || root.namespaceURI !== DAV || root.localName !== "multistatus") {
      throw new Error("无法读取 WebDAV 目录响应。");
    }

    const rootParts = this.hrefParts(base.pathname);
    const expected = requested ? [...rootParts, ...parts(requested)] : rootParts;
    const result = new Map<string, RemoteEntry>();
    for (const node of Array.from(root.children)) {
      if (node.namespaceURI !== DAV || node.localName !== "response") continue;
      const href = child(node, "href")?.textContent?.trim();
      if (!href || !(href.startsWith("/") || /^https?:\/\//i.test(href))) throw new Error("WebDAV 返回了无效的 href。");
      const url = new URL(href, base);
      const segments = this.hrefParts(url.pathname);
      if (url.origin !== base.origin || url.search || url.hash
        || expected.some((part, index) => part !== segments[index])
        || segments.length < expected.length || segments.length > expected.length + 1) {
        throw new Error("WebDAV 返回了目录范围之外的路径。");
      }

      const responseStatus = child(node, "status");
      if (responseStatus && status(node) !== 200) throw new Error(`WebDAV 无法读取资源（${requested || "根目录"}）。`);
      const props = Array.from(node.children)
        .filter(element => element.namespaceURI === DAV && element.localName === "propstat" && status(element) === 200)
        .map(element => child(element, "prop"))
        .filter((prop): prop is Element => prop !== undefined);
      const property = (name: string) => props.map(prop => child(prop, name)).find(Boolean);
      const type = property("resourcetype");
      if (!type) throw new Error(`WebDAV 缺少资源类型（${requested || "根目录"}）。`);

      let path = requested;
      if (segments.length > expected.length) {
        const name = segments[expected.length];
        if (name.includes("/") || name.includes("\\")) throw new Error("WebDAV 返回了无效的文件名。");
        path = requested ? requested + "/" + name : name;
      }
      if (result.has(path)) throw new Error(`WebDAV 重复返回路径（${path}）。`);
      const value = property("getetag")?.textContent?.trim();
      // Some WebDAV servers omit the quotes in PROPFIND but send them in HTTP headers.
      const etag = strong(value) ?? (value && /^[A-Za-z0-9._:-]+$/.test(value) ? '"' + value + '"' : undefined);
      result.set(path, {
        path, folder: Boolean(child(type, "collection")), etag,
        mtime: mtime(property("getlastmodified")?.textContent),
        size: size(property("getcontentlength")?.textContent),
      });
    }
    return result;
  }

  private async createStorage(): Promise<void> {
    const ancestors = parts(this.remotePath).slice(0, -1);
    let path = "";
    for (const name of ancestors) {
      path = path ? path + "/" + name : name;
      const response = await this.find(path, "0", this.server);
      if (response.status === 404) await this.makeFolder(path, this.server);
      else await this.readListing(response, path, this.server);
    }
    await this.makeFolder(this.remotePath, this.server);
  }

  async confirmMissing(path: string): Promise<void> {
    const response = await this.request("HEAD", path);
    if (response.status !== 404) throw new Changed(`无法确认远端文件已删除（${path}，HTTP ${response.status}）。`);
  }

  async stat(path: string): Promise<RemoteFile> {
    const response = await this.request("HEAD", path);
    if (response.status === 405 || response.status === 501) {
      const metadata = await this.find(path, "0", this.root, false);
      const entry = (await this.readEntries(metadata, path, this.root)).get(path);
      if (!entry || entry.folder) throw new Changed(`无法确认远端文件状态（${path}）`);
      return entry;
    }
    this.expect(response, [200], "HEAD", path);
    return { etag: strong(response.etag), mtime: mtime(response.lastModified), size: size(response.contentLength) };
  }

  async get(path: string, listed?: RemoteFile): Promise<RemoteContent> {
    const condition = this.requireConditionalWrites ? listed?.etag : undefined;
    const response = await this.request("GET", path, condition ? { "If-Match": condition } : {});
    return this.downloadedContent(response, path, listed);
  }

  async getIfChanged(path: string, previousEtag: string, listed?: RemoteFile): Promise<RemoteContent | undefined> {
    const response = await this.request("GET", path, { "If-None-Match": previousEtag });
    if (response.status === 304) {
      // If-None-Match uses weak comparison, so confirm the server still reports the same strong tag.
      const observed = strong(response.etag);
      if (observed === previousEtag) return;
      if (!observed) {
        const metadata = await this.request("HEAD", path);
        if (metadata.status === 200 && strong(metadata.etag) === previousEtag) return;
      }
      return this.get(path, listed);
    }
    return this.downloadedContent(response, path, listed);
  }

  private async downloadedContent(response: HttpResponse, path: string, listed?: RemoteFile): Promise<RemoteContent> {
    const content = await this.readContent(response, path, this.requireConditionalWrites ? listed?.etag : undefined);
    if (!listed || (content.etag || !listed.etag) && (content.mtime !== undefined || listed.mtime === undefined)) {
      return content;
    }

    // Tie listing-only validators to a fresh read before storing them in the baseline.
    const metadata = await this.find(path, "0", this.root, false);
    if (metadata.status === 404) throw new Changed(`远端文件在下载期间已删除（${path}）`);
    if (metadata.status !== 207) return content;
    const entry = (await this.readEntries(metadata, path, this.root)).get(path);
    if (!entry || entry.folder || (entry.size !== undefined && entry.size !== content.size)) {
      throw new Changed(`远端文件在下载期间已改变（${path}）`);
    }
    if (!sameRemoteMetadata(entry, listed)) {
      const comparable = (entry.etag && listed.etag)
        || (entry.mtime !== undefined && listed.mtime !== undefined && entry.size !== undefined && listed.size !== undefined);
      if (comparable) throw new Changed(`远端文件在下载期间已改变（${path}）`);
      return content;
    }
    return { ...content, etag: content.etag ?? entry.etag, mtime: content.mtime ?? entry.mtime };
  }

  async getIfExists(path: string): Promise<RemoteContent | undefined> {
    const response = await this.request("GET", path);
    if (response.status === 404) return;
    return this.readContent(response, path);
  }

  private async readContent(response: HttpResponse, path: string, etag?: string): Promise<RemoteContent> {
    this.expect(response, [200], "GET", path);
    const observed = strong(response.etag);
    if (etag && observed !== etag) throw new Changed(`远端 ETag 已改变（${path}）`);
    const bytes = await response.arrayBuffer();
    return { bytes, etag: observed, mtime: mtime(response.lastModified), size: bytes.byteLength };
  }

  private async makeFolder(path: string, base = this.root): Promise<void> {
    this.active();
    const response = await this.request("MKCOL", path, {}, undefined, true, base);
    if (response.status === 405) {
      await this.readListing(await this.find(path, "0", base), path, base);
      return;
    }
    this.expect(response, [201], "MKCOL", path);
  }

  private ensureFolder(path: string): Promise<void> {
    if (!path) return Promise.resolve();
    const cached = this.folders.get(path);
    if (cached) return cached;
    const operation = this.ensureFolder(parent(path)).then(() => this.makeFolder(path));
    this.folders.set(path, operation);
    return operation;
  }

  verifyWrites(): Promise<void> {
    if (!this.requireConditionalWrites || this.capabilities.writes) return Promise.resolve();
    return this.writes ??= this.probeWrites().then(() => { this.capabilities.writes = true; });
  }

  private async probeWrites(deleteFile = false): Promise<void> {
    const folder = ".webdav-vault-sync-" + crypto.randomUUID();
    const path = folder + "/probe";
    const create = { "If-None-Match": "*" };
    const original = new Uint8Array([0]).buffer;
    const replacement = new Uint8Array([1]).buffer;
    this.active();
    const collection = await this.request("MKCOL", folder, {}, undefined, true);
    this.expect(collection, [201], "MKCOL", folder);
    try {
      this.expect(await this.request("PUT", path, create, original), [201, 204], "PUT", path);
      const first = await this.get(path);
      if (!first.etag) throw new Error("WebDAV 未提供强 ETag，无法安全上传。");
      const existing = await this.request("PUT", path, create, replacement);
      const stale = await this.request("PUT", path, { "If-Match": '"invalid-' + folder + '"' }, replacement);
      if (existing.status !== 412 || stale.status !== 412 || new Uint8Array((await this.get(path)).bytes).join() !== "0") {
        throw new Error("WebDAV 未遵守条件写入，已停止上传。");
      }
      const update = await this.request("PUT", path, { "If-Match": first.etag }, replacement);
      this.expect(update, [200, 204], "PUT", path);
      const updated = await this.get(path);
      if (!updated.etag || updated.etag === first.etag || new Uint8Array(updated.bytes).join() !== "1") {
        throw new Error("WebDAV 未为更新的内容生成新的强 ETag。");
      }
      if (deleteFile) {
        const staleDelete = await this.request("DELETE", path, { "If-Match": first.etag });
        if (staleDelete.status !== 412 || (await this.get(path)).etag !== updated.etag) {
          throw new Error("WebDAV 未遵守条件删除，已停止删除。");
        }
        this.expect(await this.request("DELETE", path, { "If-Match": updated.etag }), [200, 204], "DELETE", path);
      }
    } finally {
      await this.request("DELETE", folder, {}, undefined, true).catch(() => undefined);
    }
  }

  verifyDeletes(): Promise<void> {
    if (!this.requireConditionalWrites || this.capabilities.deletes) return Promise.resolve();
    return this.deletes ??= this.probeWrites(true).then(() => { this.capabilities.deletes = true; });
  }

  async remove(path: string, etag?: string): Promise<void> {
    const headers: Record<string, string> = {};
    if (this.requireConditionalWrites) {
      if (!etag) throw new Error(`远端文件缺少强 ETag，无法安全删除（${path}）。`);
      headers["If-Match"] = etag;
    }
    await this.verifyDeletes();
    this.active();
    this.expect(await this.request("DELETE", path, headers), [200, 204], "DELETE", path);
  }

  async put(path: string, bytes: ArrayBuffer, existing?: RemoteFile, beforeWrite?: () => void): Promise<RemoteFile> {
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
    if (this.requireConditionalWrites) {
      if (existing) {
        if (!existing.etag) throw new Error(`远端文件缺少强 ETag，无法安全覆盖（${path}）。`);
        headers["If-Match"] = existing.etag;
      } else {
        headers["If-None-Match"] = "*";
      }
    }
    await this.verifyWrites();
    if (!existing) await this.ensureFolder(parent(path));
    this.active();
    beforeWrite?.();
    const response = await this.request("PUT", path, headers, bytes);
    this.expect(response, [200, 201, 204], "PUT", path);
    return { etag: strong(response.etag), mtime: mtime(response.lastModified), size: bytes.byteLength };
  }
}

export function parent(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}
