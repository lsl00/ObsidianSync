import { TextFileView, TFile, TFolder, type App, type Workspace } from "obsidian";
import { Changed, parent, parts, type RemoteFile, type WebDav } from "./webdav";

export interface Baseline {
  hash: string;
  etag?: string;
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
  uploaded: number;
  downloaded: number;
  conflicts: PendingConflict[];
  retainedEdits: string[];
  deletions: PendingDeletion[];
  resolved: string[];
  errors: string[];
}

interface Content extends Baseline {
  bytes: ArrayBuffer;
}

const workerCount = 4;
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

async function parallel<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, workerCount) }, async () => {
    while (index < items.length) await run(items[index++]);
  }));
}

export async function sync({ vault, workspace }: App, remote: WebDav, previous: Record<string, Baseline>,
  active: () => void, decision?: Decision): Promise<Result> {
  const result: Result = {
    baseline: Object.create(null) as Record<string, Baseline>,
    uploaded: 0, downloaded: 0, conflicts: [], retainedEdits: [], deletions: [], resolved: [], errors: [],
  };
  Object.assign(result.baseline, previous);

  const visible = (path: string) => path !== vault.configDir && !path.startsWith(vault.configDir + "/")
    && !path.split("/").some(part => part.startsWith("."));

  const allPaths = new Map<string, { path: string; folder: boolean }>();
  const blocked = new Set<string>();
  const pathKey = (path: string) => path.normalize("NFC").toLowerCase();
  function isBlocked(path: string): boolean {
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
    const listings: Awaited<ReturnType<WebDav["list"]>>[] = [];
    const failures: unknown[] = [];
    await parallel(folders, async folder => {
      try {
        active();
        if (!isBlocked(folder)) listings.push(await remote.list(folder));
      } catch (error) {
        failures.push(error);
      }
    });
    if (failures.length) throw failures[0];
    for (const entry of listings.flat()) {
      if (!visible(entry.path) || !record(entry.path, entry.folder)) continue;
      if (entry.folder) next.push(entry.path);
      else remoteFiles.set(entry.path, entry);
    }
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

  async function read(file: TFile, path: string): Promise<Content> {
    checkLocalPath(file, path);
    const bytes = await vault.readBinary(file);
    const hash = await digest(bytes);
    checkLocalPath(file, path);
    return { bytes, hash };
  }

  async function download(path: string, entry?: RemoteFile): Promise<Content> {
    active();
    const data = await remote.get(path, entry?.etag);
    return { ...data, hash: await digest(data.bytes) };
  }

  async function upload(path: string, content: Content, entry?: RemoteFile, file?: TFile): Promise<Baseline> {
    active();
    const etag = await remote.put(path, content.bytes, entry, file && (() => {
      checkLocalPath(file, path);
      checkEditor(workspace, file);
    }));
    if (etag) return { hash: content.hash, etag };
    const observed = await download(path);
    if (observed.hash !== content.hash) throw new Changed("上传后远端内容已改变，请重试。");
    return { hash: content.hash, etag: observed.etag };
  }

  async function applyLocal(path: string, content: Content, old?: { file: TFile; content: Content }): Promise<void> {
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
          checkLocalPath(old.file, path);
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
    if (!saved || (await read(saved, path)).hash !== content.hash) throw new Changed("本机文件在写入后已改变，请重试。");
  }

  async function ensureRemoteCopy(path: string, content: Content): Promise<void> {
    if (!remote.requireConditionalWrites) {
      const existing = await remote.getIfExists(path);
      if (existing) {
        if (await digest(existing.bytes) !== content.hash) throw new Error(`回收区路径上已有不同内容（${path}）。`);
        return;
      }
    }
    try {
      await upload(path, content);
      result.uploaded++;
    } catch (error) {
      if (!(error instanceof Changed)) throw error;
      if ((await download(path)).hash !== content.hash) {
        throw new Error(`回收区路径上已有不同内容（${path}）。`);
      }
    }
  }

  async function handle(path: string): Promise<void> {
    const file = localFiles.get(path);
    const entry = remoteFiles.get(path);
    const base = previous[path];
    if (!file && !entry) {
      if (decision) throw new Changed("两端文件已不存在，请重新同步。");
      delete result.baseline[path];
      return;
    }

    const local = file && await read(file, path);
    if (!decision && file && local && entry && local.hash === base?.hash && entry.etag && entry.etag === base.etag) return;

    const remoteUnchanged = Boolean(entry?.etag && entry.etag === base?.etag);
    let downloaded: Content | undefined;
    if (entry && (decision || !remoteUnchanged)) {
      if (!decision && base?.etag) {
        active();
        const data = await remote.getIfChanged(path, base.etag, entry.etag);
        if (data) downloaded = { ...data, hash: await digest(data.bytes) };
      } else {
        downloaded = await download(path, entry);
      }
    }
    const remoteHash = entry && (downloaded?.hash ?? base?.hash);
    const remoteEtag = downloaded ? downloaded.etag : base?.etag;

    if (decision && "localHash" in decision && (!local || !entry || local.hash !== decision.localHash
      || remoteHash !== decision.remoteHash)) throw new Changed("两端内容已经变化，请重新同步后再选择。");
    if (decision && "missing" in decision && (base?.hash !== decision.hash || local && entry
      || (file ? "remote" : "local") !== decision.missing || (local?.hash ?? remoteHash) !== decision.hash)) {
      throw new Changed("删除状态已经变化，请重新同步后再选择。");
    }

    if (!file || !local || !entry) {
      const hash = local?.hash ?? remoteHash!;
      const missing = file ? "remote" : "local";
      if (hash === base?.hash) {
        const request = { path, missing, hash } as const;
        if (!decision || !("missing" in decision)) {
          result.deletions.push(request);
          return;
        }
        active();
        if (decision.action === "delete") {
          if (file && local) {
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
          delete result.baseline[path];
          result.resolved.push(path + "（已移入回收区）");
          return;
        }
      }

      if (local && file) {
        result.baseline[path] = await upload(path, local, undefined, file);
        result.uploaded++;
      } else {
        const content = downloaded ?? await download(path, entry);
        await applyLocal(path, content);
        result.baseline[path] = { hash: content.hash, etag: content.etag };
        result.downloaded++;
      }
      if (decision?.action === "restore") result.resolved.push(path + "（已恢复）");
      else if (base) result.retainedEdits.push(path);
      return;
    }

    if (local.hash === remoteHash) {
      result.baseline[path] = { hash: local.hash, etag: remoteEtag };
      return;
    }

    if (local.hash !== base?.hash && remoteHash !== base?.hash && !decision) {
      result.conflicts.push({ path, localHash: local.hash, remoteHash: remoteHash! });
      return;
    }

    if (decision?.action === "use-local" || (!decision && remoteHash === base?.hash)) {
      if (decision && (await read(file, path)).hash !== local.hash) throw new Changed("本机文件已经变化，请重新选择。");
      result.baseline[path] = await upload(path, local, { etag: remoteEtag }, file);
      result.uploaded++;
    } else {
      const content = downloaded ?? await download(path, entry);
      await applyLocal(path, content, { file, content: local });
      result.baseline[path] = { hash: content.hash, etag: content.etag };
      result.downloaded++;
    }
    if (decision) result.resolved.push(path + "（已统一版本）");
  }

  const paths = decision ? [decision.path] : [...new Set([...localFiles.keys(), ...remoteFiles.keys(), ...Object.keys(previous)])];
  await parallel(paths, async path => {
    try {
      active();
      if (isBlocked(path)) return;
      if (visible(path)) await handle(path);
      else delete result.baseline[path];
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
