# webdav syncx

Keep your Obsidian notes and attachments in sync across devices using a WebDAV server you choose. Sync on demand or on a schedule, review conflicting versions before replacing either copy, and decide how to handle deletions.

- **Two-way sync** for Markdown notes and other visible files in your vault. The Obsidian configuration directory and hidden paths are excluded.
- **Conflict review** with a line-by-line diff for UTF-8 text and a version picker for attachments.
- **Recoverable deletions** with a confirmation step and a local or remote trash folder.
- **Incremental transfers** that skip unchanged files using local file attributes and WebDAV directory metadata. Strong ETags are used when the server provides them.

## Install

Requires Obsidian 1.13.0 or later and a reachable WebDAV server. The plugin can be enabled on desktop and mobile. See [mobile requirements](#mobile-requirements) for server configuration.

**Community Plugins.** Once listed, open **Settings → Community plugins → Browse**, search for **webdav syncx**, then install and enable it.

**Manual installation.** Download `main.js`, `manifest.json`, and `styles.css` and place them in your vault's `.obsidian/plugins/webdav-syncx/` directory. If the vault uses a custom Obsidian configuration directory, use its `plugins/webdav-syncx/` subdirectory. Reload Obsidian and enable the plugin under **Community plugins**. [GitHub Releases](https://github.com/lsl00/ObsidianSync/releases)

## Set up sync

The plugin currently uses Chinese labels. Use the labels below to find each setting.

| Setting | What to enter |
| --- | --- |
| **WebDAV 服务器地址** | Your WebDAV base URL, such as `https://example.com/dav/`. Use the final URL served by your provider. The plugin rejects HTTP redirects. |
| **存放路径** | The folder relative to the base URL, such as `Obsidian/Work Notes`. It defaults to the vault name. Leave it blank to use the base directory. Missing folders are created when testing or running sync. |
| **用户名** and **密码** | Your server's username and password, if required. |
| **自动同步间隔** | The interval in minutes. Leave it at `0` for manual sync. |

1. Use the same dedicated WebDAV folder on every device that syncs this vault.
2. Select **保存设置** (Save settings), then **测试已保存的连接** (Test saved connection).
3. Use the ribbon button or run **立即同步** (Sync now) from the command palette. Open **查看同步结果和待处理文件** (View sync results and pending files) to review conflicts, deletions, or errors.

## Conflicts and deletions

| Situation | What happens |
| --- | --- |
| Both sides edit the same file, or the first sync finds different files at the same path | Sync leaves both versions in place. For text, review the diff. For a binary file, choose the version directly. Choose the local or remote version to use on both sides. |
| One side deletes a file and the other still has the last synced version | Choose whether to restore the missing copy or move the remaining copy to trash. |
| One side deletes a file and the other edits it | Sync keeps the edited version and restores the missing copy. |

Local trash is in `.trash/` inside the vault. Remote trash is under `.webdav-vault-sync-trash/<record ID>/<original path>` in the configured WebDAV folder. You can copy files back from either location. Renames are handled as a new path and a deletion at the old path, so the old path may appear in the pending-deletion list.

A file with unsaved editor changes is skipped when an operation would modify or upload it. Save the file and run sync again.

### Concurrent writes

**强制条件写入** (Require conditional writes) is off by default for server compatibility. With it off, simultaneous operations on the same path can overwrite or delete a version that another device just wrote. Enable it if your server supports strong ETags and conditional requests. The plugin tests that support in a temporary remote directory before writing user files.

## Network and privacy

The plugin connects to the WebDAV endpoint you configure to list, download, upload, and delete vault files. It sends no telemetry. It uses HTTP Basic authentication when credentials are configured and stores the password in Obsidian SecretStorage. Each device keeps its sync history locally in the plugin's vault data.

Use HTTPS to encrypt traffic in transit. HTTP sends both credentials and file contents without transport encryption. Your WebDAV server receives the original file contents.

### Mobile requirements

Mobile requests run through Obsidian's WebView. For cross-origin access, your server must allow the WebView origin, respond to `OPTIONS` preflight requests, and allow `PROPFIND`, `MKCOL`, `GET`, `HEAD`, `PUT`, and `DELETE`. Allow the `Authorization`, `Content-Type`, `Depth`, `If-Match`, and `If-None-Match` request headers. Expose the `ETag` response header with `Access-Control-Expose-Headers` so sync can read it. The mobile OS or WebView may block plain HTTP.

### Downloads on an unchanged vault

Each device compares its local file attributes and the server's directory metadata with their own last synced values. With no strong ETag, the server's last-modified time and file size determine which remote files need a content check. An edit that preserves both can be missed. Run **完整内容校验并同步** (Verify all file contents and sync) to compare both copies from scratch. Servers that supply neither usable ETags nor a timestamp and size require downloads for content comparison. An upgrade may need one sync to populate the new metadata.

## Upgrade from a previous plugin ID

Disable the old plugin first. In the same vault, copy `data.json` from the old plugin directory (`plugins/webdav-vault-sync/` or `plugins/webdav-sync/`) to `plugins/webdav-syncx/` under the Obsidian configuration directory before enabling the new plugin. This preserves the settings and sync history. A previously configured full WebDAV folder URL becomes the base URL with an empty storage path.

## Develop and report issues

```sh
npm ci
npm test
npm run build
```

The build writes `main.js` to the repository root. For testing in a vault, install it with `manifest.json` and `styles.css` as described above.

When reporting a bug, include your Obsidian version, platform, WebDAV server, and the relevant sync error. Remove credentials and private file paths before posting. [GitHub Issues](https://github.com/lsl00/ObsidianSync/issues)

## Third-party software

The plugin bundles the `diff` library for text comparisons.

<details>
<summary>BSD 3-Clause license for diff</summary>

```text
BSD 3-Clause License

Copyright (c) 2009-2015, Kevin Decker <kpdecker@gmail.com>
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

</details>
