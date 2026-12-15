import { Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, TFolder, Vault, type TAbstractFile } from "obsidian";
import { diffLines } from "diff";
import { LocalChanges, preview, sync, type Baseline, type Decision, type PendingConflict, type Result } from "./sync";
import { endpoint, storagePath, WebDav, type Capabilities } from "./webdav";

interface Configuration {
  serverUrl: string;
  remotePath: string;
  username: string;
  secretId: string;
  intervalMinutes: number;
  requireConditionalWrites: boolean;
}

interface Stored {
  configuration: Configuration;
  state?: { scope: string; files: Record<string, Baseline> };
}

type Saved = Partial<Omit<Stored, "configuration">> & { configuration?: Partial<Configuration> & { url?: string } };

const defaults: Configuration = {
  serverUrl: "", remotePath: "", username: "", secretId: "", intervalMinutes: 0, requireConditionalWrites: false,
};

export default class WebDavSyncPlugin extends Plugin {
  data: Stored = { configuration: defaults };
  last?: Result;
  running = false;
  private unloaded = false;
  private nextRun = Infinity;
  private capabilities: Capabilities = {};
  private statusModal?: StatusModal;
  private syncNotice?: Notice;
  private readonly changes = new LocalChanges();

  async onload(): Promise<void> {
    const saved = await this.loadData() as Saved | null;
    const { url: legacyUrl, ...settings } = saved?.configuration ?? {};
    this.data = {
      configuration: {
        ...defaults,
        ...settings,
        serverUrl: settings.serverUrl ?? legacyUrl ?? "",
        remotePath: settings.remotePath ?? (legacyUrl ? "" : this.app.vault.getName()),
      },
      state: saved?.state,
    };
    this.schedule();
    this.addSettingTab(new ConnectionSettings(this));
    this.addRibbonIcon("refresh-cw", "WebDAV 同步", () => void this.run());
    this.addCommand({ id: "sync", name: "立即同步", callback: () => void this.run() });
    this.addCommand({ id: "full-sync", name: "完整内容校验并同步", callback: () => void this.run(false, undefined, true) });
    this.addCommand({ id: "status", name: "查看同步结果和待处理文件", callback: () => this.showStatus() });
    const mark = (file: TAbstractFile) => {
      if (file instanceof TFile) this.changes.mark(file);
    };
    this.registerEvent(this.app.vault.on("create", mark));
    this.registerEvent(this.app.vault.on("modify", mark));
    this.registerEvent(this.app.vault.on("rename", file => {
      if (file instanceof TFolder) Vault.recurseChildren(file, mark);
      else mark(file);
    }));
    this.registerEvent(this.app.vault.on("delete", mark));
    this.registerInterval(window.setInterval(() => {
      if (Date.now() >= this.nextRun && !this.running) void this.run(true);
    }, 30_000));
  }

  onunload(): void {
    this.unloaded = true;
    this.syncNotice?.hide();
    this.statusModal?.close();
  }

  private showStatus(): void {
    if (this.statusModal?.contentEl.isConnected) return;
    this.statusModal = new StatusModal(this);
    this.statusModal.open();
  }

  private schedule(): void {
    const minutes = this.data.configuration.intervalMinutes;
    this.nextRun = minutes > 0 ? Date.now() + minutes * 60_000 : Infinity;
  }

  private active = (): void => {
    if (this.unloaded) throw new Error("插件已卸载。");
  };

  client(): WebDav {
    const { serverUrl, remotePath, username, secretId, requireConditionalWrites } = this.data.configuration;
    if (!serverUrl) throw new Error("请先在插件设置中填写 WebDAV 服务器地址。");
    const password = secretId ? this.app.secretStorage.getSecret(secretId) ?? "" : "";
    return new WebDav(endpoint(serverUrl), remotePath, username, password, this.capabilities, requireConditionalWrites, this.active);
  }

  async configure(serverUrl: string, remotePath: string, username: string, password: string, clear: boolean, interval: string,
    requireConditionalWrites: boolean): Promise<void> {
    if (this.running) throw new Error("请在本次同步结束后修改设置。");
    const intervalMinutes = Number(interval);
    if (!/^\d*$/.test(interval) || !Number.isSafeInteger(intervalMinutes) || intervalMinutes > 1440) {
      throw new Error("自动同步间隔请输入 0 到 1440 分钟。");
    }
    if (username.includes(":")) throw new Error("WebDAV 用户名不能包含冒号。");
    serverUrl = endpoint(serverUrl).href;
    remotePath = storagePath(remotePath);
    const old = this.data.configuration;
    const connectionChanged = old.serverUrl !== serverUrl || old.username !== username;
    const targetChanged = connectionChanged || old.remotePath !== remotePath;
    const credentialsChanged = connectionChanged || clear || Boolean(password);
    let secretId = old.secretId;
    if (credentialsChanged) secretId = !clear && password ? this.manifest.id + "-" + crypto.randomUUID() : "";
    const configuration = { serverUrl, remotePath, username, secretId, intervalMinutes, requireConditionalWrites };
    const data = { ...this.data, configuration };
    this.running = true;
    try {
      const newSecret = secretId && secretId !== old.secretId;
      if (newSecret) this.app.secretStorage.setSecret(secretId, password);
      try {
        await this.saveData(data);
      } catch (error) {
        if (newSecret) this.app.secretStorage.setSecret(secretId, "");
        throw error;
      }
      this.data = data;
      if (targetChanged || credentialsChanged) {
        this.last = undefined;
        this.statusModal?.close();
      }
      if (targetChanged || credentialsChanged || old.requireConditionalWrites !== requireConditionalWrites) this.capabilities = {};
      this.schedule();
      if (old.secretId && old.secretId !== secretId) this.app.secretStorage.setSecret(old.secretId, "");
    } finally {
      this.running = false;
    }
  }

  async testConnection(): Promise<void> {
    if (this.running) throw new Error("已有 WebDAV 操作正在运行。");
    this.running = true;
    try {
      this.capabilities = {};
      const client = this.client();
      await client.list("");
      await client.verifyWrites();
    } finally {
      this.running = false;
    }
  }

  async run(automatic = false, decision?: Decision, full = false): Promise<void> {
    if (this.running) {
      if (!automatic) new Notice("已有 WebDAV 操作正在运行。");
      return;
    }
    this.running = true;
    try {
      const client = this.client();
      this.syncNotice = new Notice("开始 Sync…", 0);
      const scope = JSON.stringify([client.rootUrl, this.data.configuration.username]);
      const stored = this.data.state;
      const baseline = Object.assign(Object.create(null) as Record<string, Baseline>, stored?.scope === scope ? stored.files : {});
      const result = await sync(this.app, client, baseline, this.active, { decision, full, changes: this.changes });
      this.active();
      if (result.baseline !== baseline || stored?.scope !== scope) {
        const data = { ...this.data, state: { scope, files: result.baseline } };
        await this.saveData(data);
        this.active();
        this.data = data;
      }
      this.changes.acknowledge(result.checked);
      if (decision && this.last) {
        result.conflicts.push(...this.last.conflicts.filter(item => item.path !== decision.path || result.errors.length));
        result.deletions.push(...this.last.deletions.filter(item => item.path !== decision.path || result.errors.length));
      }
      this.last = result;
      new Notice(summary(result), 6500);
      if (!automatic && !decision && (result.conflicts.length || result.deletions.length || result.errors.length)) {
        this.showStatus();
      }
    } catch (error) {
      if (!this.unloaded) new Notice(message(error), 8000);
    } finally {
      this.syncNotice?.hide();
      this.syncNotice = undefined;
      this.running = false;
      this.schedule();
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summary(result: Result): string {
  return `Sync 完成 · 上传 ${result.uploaded} · 下载 ${result.downloaded} · 内容冲突 ${result.conflicts.length} · 待确认删除 ${result.deletions.length} · 失败 ${result.errors.length}`;
}

class ConnectionSettings extends PluginSettingTab {
  constructor(private readonly plugin: WebDavSyncPlugin) {
    super(plugin.app, plugin);
  }

  display(): void {
    this.containerEl.empty();
    const saved = this.plugin.data.configuration;
    let { serverUrl, remotePath, username, requireConditionalWrites } = saved;
    let interval = String(saved.intervalMinutes);
    let password = "";
    let clear = false;
    new Setting(this.containerEl).setName("WebDAV 服务器地址").setDesc("填写 WebDAV 服务的基础 URL。")
      .addText(text => text.setPlaceholder("https://example.com/dav/").setValue(serverUrl).onChange(value => { serverUrl = value; }));
    new Setting(this.containerEl).setName("存放路径").setDesc("相对于服务器地址，默认为当前仓库名称。缺失目录会自动创建，留空使用基础目录。")
      .addText(text => text.setValue(remotePath).onChange(value => { remotePath = value; }));
    new Setting(this.containerEl).setName("用户名")
      .addText(text => text.setValue(username).onChange(value => { username = value; }));
    new Setting(this.containerEl).setName("密码").setDesc("使用 Obsidian 的 SecretStorage。连接未更改时，留空会保留已保存的密码。")
      .addText(text => {
        text.inputEl.type = "password";
        text.onChange(value => { password = value; });
      });
    new Setting(this.containerEl).setName("清除已保存的密码")
      .addToggle(toggle => toggle.onChange(value => { clear = value; }));
    new Setting(this.containerEl).setName("自动同步间隔").setDesc("单位为分钟。设置为 0 时仅手动同步。")
      .addText(text => text.setValue(interval).onChange(value => { interval = value; }));
    new Setting(this.containerEl).setName("强制条件写入")
      .setDesc("默认关闭。关闭时，其他设备在同步期间写入的远端版本可能被覆盖或删除。")
      .addToggle(toggle => toggle.setValue(requireConditionalWrites).onChange(value => { requireConditionalWrites = value; }));
    new Setting(this.containerEl)
      .addButton(button => button.setButtonText("保存设置").setCta().onClick(async () => {
        try {
          await this.plugin.configure(serverUrl, remotePath, username.trim(), password, clear, interval.trim(), requireConditionalWrites);
          new Notice("已保存 WebDAV 设置。");
          this.display();
        } catch (error) {
          new Notice(message(error), 8000);
        }
      }))
      .addButton(button => button.setButtonText("测试已保存的连接").onClick(async () => {
        try {
          await this.plugin.testConnection();
          new Notice(this.plugin.data.configuration.requireConditionalWrites ? "连接和条件写入测试通过。" : "WebDAV 目录可访问。");
        } catch (error) {
          new Notice(message(error), 8000);
        }
      }));
  }
}

class StatusModal extends Modal {
  constructor(private readonly plugin: WebDavSyncPlugin) {
    super(plugin.app);
  }

  onOpen(): void {
    this.render();
  }

  private isCurrent(result: Result): boolean {
    if (this.plugin.last === result && this.contentEl.isConnected) return true;
    if (this.contentEl.isConnected) {
      new Notice("同步结果已更新，请重新选择。");
      this.render();
    }
    return false;
  }

  private async resolve(result: Result, decision: Decision): Promise<void> {
    if (!this.isCurrent(result)) return;
    await this.plugin.run(false, decision);
    if (this.contentEl.isConnected) this.render();
  }

  private render(): void {
    this.setTitle("WebDAV 同步结果");
    this.contentEl.empty();
    const result = this.plugin.last;
    this.contentEl.createEl("p", { text: result ? summary(result) : "当前会话还没有同步结果。" });
    new Setting(this.contentEl).addButton(button => button.setButtonText("立即同步").onClick(async () => {
      await this.plugin.run();
      if (this.contentEl.isConnected) this.render();
    }));
    if (!result) return;

    for (const item of [...result.conflicts].sort((a, b) => a.path.localeCompare(b.path))) {
      new Setting(this.contentEl).setName(item.path).setDesc("两端内容不同")
        .addButton(button => button.setButtonText("查看并选择").onClick(() => void this.inspect(result, item)));
    }
    for (const item of [...result.deletions].sort((a, b) => a.path.localeCompare(b.path))) {
      new Setting(this.contentEl).setName(item.path)
        .setDesc(item.missing === "local" ? "本机已删除，远端仍有原版" : "远端已删除，本机仍有原版")
        .addButton(button => button.setButtonText("恢复缺失端").onClick(() => this.resolve(result, { ...item, action: "restore" })))
        .addButton(button => button.setButtonText("将剩余版本移入回收区").setWarning()
          .onClick(() => this.resolve(result, { ...item, action: "delete" })));
    }
    for (const path of result.retainedEdits) this.contentEl.createEl("p", { text: path + "（已保留编辑版并恢复缺失端）" });
    for (const resolution of result.resolved) this.contentEl.createEl("p", { text: resolution });
    for (const error of result.errors) this.contentEl.createEl("p", { text: error });
  }

  private async inspect(result: Result, item: PendingConflict): Promise<void> {
    if (!this.isCurrent(result)) return;
    this.setTitle(item.path);
    this.contentEl.empty();
    const body = this.contentEl.createDiv();
    new Setting(this.contentEl).addButton(button => button.setButtonText("返回").onClick(() => this.render()));
    body.createEl("p", { text: "正在读取两端版本…" });
    try {
      const versions = await preview(this.app, this.plugin.client(), item);
      if (!body.isConnected || !this.isCurrent(result)) return;
      body.empty();
      if (versions) {
        body.createEl("p", { text: "− 本机版，+ 远端版" });
        const diff = diffLines(versions.local, versions.remote, { timeout: 250 });
        if (diff) {
          const lines = body.createEl("pre", { cls: "webdav-sync-diff" });
          for (const part of diff) {
            const prefix = part.added ? "+ " : part.removed ? "− " : "  ";
            lines.createSpan({
              cls: part.added ? "webdav-sync-added" : part.removed ? "webdav-sync-removed" : undefined,
              text: part.value.match(/[^\n]*\n|[^\n]+$/g)?.map(line => prefix + line).join("") ?? "",
            });
            if (!part.value.endsWith("\n")) lines.appendText("\n\\ 文件末尾无换行\n");
          }
        } else {
          body.createEl("p", { text: "差异计算超时，可查看两端完整文本。" });
          body.createEl("h3", { text: "本机版" });
          body.createEl("pre", { cls: "webdav-sync-diff", text: versions.local });
          body.createEl("h3", { text: "远端版" });
          body.createEl("pre", { cls: "webdav-sync-diff", text: versions.remote });
        }
      } else {
        body.createEl("p", { text: "二进制文件。请选择两端要采用的版本。" });
      }

      new Setting(body)
        .addButton(button => button.setButtonText("两端采用本机版").onClick(() => this.resolve(result, { ...item, action: "use-local" })))
        .addButton(button => button.setButtonText("两端采用远端版").onClick(() => this.resolve(result, { ...item, action: "use-remote" })));
    } catch (error) {
      body.empty();
      body.createEl("p", { text: message(error) });
    }
  }
}
