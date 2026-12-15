import { TextFileView, TFile, TFolder, type App, type Workspace } from "obsidian";
import { Changed, parent, parts, sameRemoteMetadata, type RemoteFile, type WebDav } from "./webdav";

interface LocalStamp {
  mtime: number;
  ctime: number;
  size: number;
}

export interface Baseline extends RemoteFile {
  hash: string;
  local?: LocalStamp;
}

export class LocalChanges {
  private readonly dirty = new WeakMap<TFile, symbol>();

  mark(file: TFile): void {
    this.dirty.set(file, Symbol());
  }

  revision(file: TFile): symbol | undefined {
    return this.dirty.get(file);
  }

  acknowledge(checked: ReadonlyMap<TFile, symbol>): void {
    for (const [file, revision] of checked) {
      if (this.dirty.get(file) === revision) this.dirty.delete(file);
    }
  }
}

export interface PendingDeletion {
  path: string;
  missing: "local" | "remote";
  hash: string;
}

export interface PendingConflict {
  path: string;
  localHash: string;
  remoteHash: string;
}

export type Decision =
  | ({ action: "restore" | "delete" } & PendingDeletion)
  | ({ action: "use-local" | "use-remote" } & PendingConflict);

export interface Result {
  baseline: Record<string, Baseline>;
  checked: Map<TFile, symbol>;
  uploaded: number;
  downloaded: number;
  conflicts: PendingConflict[];
  retainedEdits: string[];
  deletions: PendingDeletion[];
  resolved: string[];
  errors: string[];
}

interface Content {
  hash: string;
  bytes: ArrayBuffer;
}

interface LocalContent extends Content {
  stamp?: LocalStamp;
  revision?: symbol;
}

interface SyncOptions {
  decision?: Decision;
  full?: boolean;
  changes?: LocalChanges;
}

const directoryWorkers = 10;
const fileWorkers = 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function utf8(bytes: ArrayBuffer): string | undefined {
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

function checkEditor(workspace: Workspace, file: TFile): void {
  workspace.iterateAllLeaves(({ view }) => {
    if (view instanceof TextFileView && view.file === file && view.getViewData() !== view.data) {
      throw new Changed("文件在编辑器中有尚未保存的修改，请保存后重试。");
    }
  });
}

async function digest(bytes: BufferSource): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function parallel<T>(items: T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    while (index < items.length) await run(items[index++]);
  }));
}

function sameStamp(a?: LocalStamp, b?: LocalStamp): boolean {
  return a?.mtime === b?.mtime && a?.ctime === b?.ctime && a?.size === b?.size;
}

function snapshot(file: TFile): LocalStamp | undefined {
  const { mtime, ctime, size } = file.stat;
  if (mtime > 0 && Number.isFinite(mtime) && Number.isFinite(ctime) && Number.isSafeInteger(size) && size >= 0) {
    return { mtime, ctime, size };
  }
}

export async function sync({ vault, workspace }: App, remote: WebDav, previous: Record<string, Baseline>,
  active: () => void, { decision, full, changes = new LocalChanges() }: SyncOptions = {}): Promise<Result> {
  const result: Result = {
    baseline: previous,
    checked: new Map(),
    uploaded: 0, downloaded: 0, conflicts: [], retainedEdits: [], deletions: [], resolved: [], errors: [],
  };

  function editBaseline(): Record<string, Baseline> {
    if (result.baseline === previous) result.baseline = Object.assign(Object.create(null), previous);
    return result.baseline;
  }

  function clearBaseline(path: string): void {
    if (Object.prototype.hasOwnProperty.call(previous, path)) delete editBaseline()[path];
  }

  function accept(path: string, hash: string, remoteFile: RemoteFile, file: TFile, local: Pick<LocalContent, "stamp" | "revision">): void {
    const { etag, mtime, size } = remoteFile;
    const old = previous[path];
    if (hash !== old?.hash || etag !== old?.etag || mtime !== old?.mtime || size !== old?.size || !sameStamp(old?.local, local.stamp)) {
      editBaseline()[path] = { hash, etag, mtime, size, local: local.stamp };
    }
    if (local.revision) result.checked.set(file, local.revision);
  }

  const visible = (path: string) => path !== vault.configDir && !path.startsWith(vault.configDir + "/")
    && !path.split("/").some(part => part.startsWith("."));

  const allPaths = new Map<string, { path: string; folder: boolean }>();
  const blocked = new Set<string>();
  const pathKey = (path: string) => path.normalize("NFC").toLowerCase();
  function isBlocked(path: string): boolean {
    if (!blocked.size) return false;
    for (let key = pathKey(path); key; key = parent(key)) {
      if (blocked.has(key)) return true;
    }
    return false;
  }

  function record(path: string, folder: boolean): boolean {
    if (isBlocked(path)) return false;
    const key = pathKey(path);
    try {
      parts(path);
    } catch (error) {
      blocked.add(key);
      result.errors.push(error instanceof Error ? error.message : String(error));
      return false;
    }
    const entry = allPaths.get(key);
    if (entry && (entry.path !== path || entry.folder !== folder)) {
      blocked.add(key);
      result.errors.push(`存在路径冲突（${entry.path} / ${path}）`);
      return false;
    }
    allPaths.set(key, { path, folder });
    return true;
  }

  const localFiles = new Map<string, TFile>();
  for (const entry of vault.getAllLoadedFiles()) {
    if (!entry.path || entry.path === "/" || !visible(entry.path)) continue;
    if (record(entry.path, entry instanceof TFolder) && entry instanceof TFile) localFiles.set(entry.path, entry);
  }

  const remoteFiles = new Map<string, RemoteFile>();
  let folders = [""];
  while (folders.length) {
    const next: string[] = [];
    // Finish enumeration before any operation can interpret an absent file as deleted.
    const failures: unknown[] = [];
    await parallel(folders, directoryWorkers, async folder => {
      try {
        active();
        if (isBlocked(folder)) return;
        for (const entry of await remote.list(folder)) {
          if (!visible(entry.path) || !record(entry.path, entry.folder)) continue;
          if (entry.folder) next.push(entry.path);
          else remoteFiles.set(entry.path, entry);
        }
      } catch (error) {
        failures.push(error);
      }
    });
    if (failures.length) throw failures[0];
    folders = next;
  }
  active();
  await remote.verifyWrites();

  const localFolders = new Map<string, Promise<void>>();
  function ensureLocalFolder(path: string): Promise<void> {
    if (!path) return Promise.resolve();
    const cached = localFolders.get(path);
    if (cached) return cached;
    const operation = ensureLocalFolder(parent(path)).then(async () => {
      active();
      if (!(vault.getAbstractFileByPath(path) instanceof TFolder)) await vault.createFolder(path);
    });
    localFolders.set(path, operation);
    return operation;
  }

  function checkLocalPath(file: TFile, path: string): void {
    if (vault.getFileByPath(path) !== file) throw new Changed("本机路径已改变，请重试。");
  }

  function checkLocalVersion(file: TFile, path: string, local: LocalContent): void {
    checkLocalPath(file, path);
    if (changes.revision(file) !== local.revision || (local.stamp && !sameStamp(file.stat, local.stamp))) {
      throw new Changed("本机文件在同步期间已修改，请重试。");
    }
  }

  async function read(file: TFile, path: string): Promise<LocalContent> {
    checkLocalPath(file, path);
    const stamp = snapshot(file);
    const revision = changes.revision(file);
    const bytes = await vault.readBinary(file);
    const hash = await digest(bytes);
    const content = { bytes, hash, stamp, revision };
    checkLocalVersion(file, path, content);
    if (stamp?.size === 0 && bytes.byteLength > 0) return { ...content, stamp: undefined };
    if (stamp && stamp.size !== bytes.byteLength) throw new Changed("本机文件大小已改变，请重试。");
    return content;
  }

  async function download(path: string, entry?: RemoteFile): Promise<Content & RemoteFile> {
    active();
    const data = await remote.get(path, entry);
    return { ...data, hash: await digest(data.bytes) };
  }

  async function upload(path: string, file: TFile, content: LocalContent, entry?: RemoteFile): Promise<void> {
    active();
    let written = await remote.put(path, content.bytes, entry, () => {
      checkLocalVersion(file, path, content);
      checkEditor(workspace, file);
    });
    if (written.mtime === undefined) {
      const observed = await remote.stat(path);
      if ((observed.size !== undefined && observed.size !== content.bytes.byteLength)
        || (written.etag && observed.etag && written.etag !== observed.etag)) {
        throw new Changed("上传后远端内容已改变，请重试。");
      }
      written = { ...observed, etag: written.etag ?? observed.etag, size: observed.size ?? written.size };
    }
    accept(path, content.hash, written, file, content);
  }

  async function applyLocal(path: string, content: Content & RemoteFile, old?: { file: TFile; content: LocalContent }): Promise<void> {
    active();
    if (!old) {
      await ensureLocalFolder(parent(path));
      active();
      if (await vault.adapter.exists(path)) throw new Changed("本机路径已存在，请重试。");
      active();
      await vault.createBinary(path, content.bytes);
    } else {
      const markdown = old.file.extension.toLowerCase() === "md";
      const expected = markdown ? utf8(old.content.bytes) : undefined;
      const replacement = markdown ? utf8(content.bytes) : undefined;
      if (expected !== undefined && replacement !== undefined) {
        checkLocalPath(old.file, path);
        checkEditor(workspace, old.file);
        await vault.process(old.file, current => {
          active();
          if (current !== expected) {
            throw new Changed("笔记在同步期间已修改，请重试。");
          }
          checkLocalVersion(old.file, path, old.content);
          checkEditor(workspace, old.file);
          return replacement;
        });
      } else {
        const current = await read(old.file, path);
        if (current.hash !== old.content.hash || vault.getFileByPath(path) !== old.file) {
          throw new Changed("附件在同步期间已修改，请重试。");
        }
        active();
        checkEditor(workspace, old.file);
        await vault.modifyBinary(old.file, content.bytes);
      }
    }
    const saved = vault.getFileByPath(path);
    if (!saved) throw new Changed("本机文件在写入后已改变，请重试。");
    const validated = await read(saved, path);
    if (validated.hash !== content.hash) throw new Changed("本机文件在写入后已改变，请重试。");
    accept(path, content.hash, content, saved, validated);
  }

  async function ensureRemoteCopy(path: string, content: Content): Promise<void> {
    if (!remote.requireConditionalWrites) {
      const existing = await remote.getIfExists(path);
      if (existing) {
        if (await digest(existing.bytes) !== content.hash) throw new Error(`回收区路径上已有不同内容（${path}）。`);
        return;
      }
    }
    active();
    const created = await remote.put(path, content.bytes).then(() => true, error => {
      if (!(error instanceof Changed)) throw error;
      return false;
    });
    if ((await download(path)).hash !== content.hash) {
      throw new Error(`回收区路径上已有不同内容（${path}）。`);
    }
    if (created) result.uploaded++;
  }

  async function handle(path: string): Promise<void> {
    const file = localFiles.get(path);
    const entry = remoteFiles.get(path);
    const base = previous[path];
    if (!file && !entry) {
      if (decision) throw new Changed("两端文件已不存在，请重新同步。");
      clearBaseline(path);
      return;
    }

    const remoteUnchanged = !!(entry && base && sameRemoteMetadata(entry, base));
    const localUnchanged = !full && !decision && !!(file && base?.local &&
      !changes.revision(file) && sameStamp(file.stat, base.local));
    if (localUnchanged && remoteUnchanged) return;

    let local = file && !localUnchanged ? await read(file, path) : undefined;
    let downloaded: (Content & RemoteFile) | undefined;
    const needsStrictTag = remote.requireConditionalWrites && local && local.hash !== base?.hash && !entry?.etag && !base?.etag;
    if (entry && (full || decision || !remoteUnchanged || needsStrictTag)) {
      if (!full && !decision && base?.etag) {
        active();
        const data = await remote.getIfChanged(path, base.etag, entry);
        if (data) downloaded = { ...data, hash: await digest(data.bytes) };
      } else {
        downloaded = await download(path, entry);
      }
    }
    // A conditional read can confirm the previous representation even if listing metadata disagrees.
    let observedRemote = downloaded ?? entry;
    if (!downloaded && entry && base?.etag && entry.etag !== base.etag) {
      observedRemote = entry.etag ? { etag: base.etag } : { ...entry, etag: base.etag };
    }
    const remoteHash = entry && (downloaded?.hash ?? base?.hash);
    // Re-read a presumed unchanged local file before applying remote content.
    if (file && !local && downloaded && downloaded.hash !== base?.hash) local = await read(file, path);
    const localHash = file && (local?.hash ?? base?.hash);

    if (decision && "localHash" in decision && (!local || !entry || local.hash !== decision.localHash
      || remoteHash !== decision.remoteHash)) throw new Changed("两端内容已经变化，请重新同步后再选择。");
    if (decision && "missing" in decision && (base?.hash !== decision.hash || local && entry
      || (file ? "remote" : "local") !== decision.missing || (local?.hash ?? remoteHash) !== decision.hash)) {
      throw new Changed("删除状态已经变化，请重新同步后再选择。");
    }

    if (!file || !entry) {
      const hash = localHash ?? remoteHash!;
      const missing = file ? "remote" : "local";
      if (hash === base?.hash) {
        const request = { path, missing, hash } as const;
        if (!decision || !("missing" in decision)) {
          result.deletions.push(request);
          return;
        }
        active();
        if (decision.action === "delete") {
          if (file) {
            // Recheck the missing side before honoring a decision based on its absence.
            await remote.confirmMissing(path);
            if ((await read(file, path)).hash !== hash) throw new Changed("本机文件已修改，请重新确认删除。");
            active();
            checkEditor(workspace, file);
            await vault.trash(file, false);
          } else {
            const content = downloaded ?? await download(path, entry);
            if (content.hash !== hash) throw new Changed("远端文件已修改，请重新确认删除。");
            if (remote.requireConditionalWrites && !content.etag) throw new Error("远端文件缺少强 ETag，无法安全删除。");
            const backup = ".webdav-vault-sync-trash/" + (await digest(encoder.encode(path + "\n" + hash))) + "/" + path;
            await remote.verifyDeletes();
            await ensureRemoteCopy(backup, content);
            if (!remote.requireConditionalWrites && (await download(path)).hash !== hash) {
              throw new Changed("远端文件已修改，请重新确认删除。");
            }
            active();
            if (await vault.adapter.exists(path)) throw new Changed("本机文件已恢复，请重新确认删除。");
            active();
            await remote.remove(path, content.etag);
          }
          clearBaseline(path);
          result.resolved.push(path + "（已移入回收区）");
          return;
        }
      }

      if (file) {
        await upload(path, file, local ?? await read(file, path));
        result.uploaded++;
      } else {
        const content = downloaded ?? await download(path, entry);
        await applyLocal(path, content);
        result.downloaded++;
      }
      if (decision?.action === "restore") result.resolved.push(path + "（已恢复）");
      else if (base) result.retainedEdits.push(path);
      return;
    }

    if (localHash === remoteHash) {
      accept(path, localHash!, observedRemote!, file, local ?? { stamp: base?.local });
      return;
    }

    if (localHash !== base?.hash && remoteHash !== base?.hash && !decision) {
      result.conflicts.push({ path, localHash: localHash!, remoteHash: remoteHash! });
      return;
    }

    if (decision?.action === "use-local" || (!decision && remoteHash === base?.hash)) {
      await upload(path, file, local!, observedRemote);
      result.uploaded++;
    } else {
      const content = downloaded ?? await download(path, entry);
      await applyLocal(path, content, { file, content: local! });
      result.downloaded++;
    }
    if (decision) result.resolved.push(path + "（已统一版本）");
  }

  const paths = decision ? [decision.path] : [...new Set([...localFiles.keys(), ...remoteFiles.keys(), ...Object.keys(previous)])];
  await parallel(paths, fileWorkers, async path => {
    try {
      active();
      if (isBlocked(path)) return;
      if (visible(path)) await handle(path);
      else clearBaseline(path);
    } catch (error) {
      result.errors.push(path + " · " + (error instanceof Error ? error.message : String(error)));
    }
  });
  return result;
}

const binaryExtensions = new Set(("bin db sqlite pdf png jpg jpeg gif webp avif bmp ico tiff heic heif "
  + "mp3 wav ogg m4a flac aac opus mp4 mov webm mkv avi zip gz tgz bz2 xz 7z rar tar zst "
  + "doc docx xls xlsx ppt pptx odt ods odp exe dll so wasm woff woff2 ttf otf psd").split(" "));

export async function preview({ vault, workspace }: App, remote: WebDav, item: PendingConflict):
  Promise<{ local: string; remote: string } | undefined> {
  const file = vault.getFileByPath(item.path);
  if (!file) throw new Changed("本机文件已变化，请重新同步。");
  if (binaryExtensions.has(file.extension.toLowerCase())) return;
  const [localBytes, received] = await Promise.all([vault.readBinary(file), remote.get(item.path)]);
  if (vault.getFileByPath(item.path) !== file || await digest(localBytes) !== item.localHash || await digest(received.bytes) !== item.remoteHash) {
    throw new Changed("两端内容已经变化，请重新同步后再选择。");
  }
  checkEditor(workspace, file);
  const local = utf8(localBytes);
  const remoteText = utf8(received.bytes);
  const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
  if (local === undefined || remoteText === undefined || controls.test(local) || controls.test(remoteText)) return;
  return { local, remote: remoteText };
}
