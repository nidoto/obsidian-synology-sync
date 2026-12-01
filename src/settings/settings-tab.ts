import {
  App,
  ButtonComponent,
  Modal,
  PluginSettingTab,
  Setting,
  Notice,
  Debouncer,
  debounce,
} from 'obsidian';
import type SynologySyncPlugin from '../main';
import { msg } from '../i18n';
import { SyncProgressModal } from '../ui/sync-progress-modal';

export class SynologySyncSettingTab extends PluginSettingTab {
  plugin: SynologySyncPlugin;
  private debouncedSaveConnection: Debouncer<[], void>;
  private debouncedSaveSettings: Debouncer<[], void>;

  constructor(app: App, plugin: SynologySyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;

    this.debouncedSaveConnection = debounce(
      () => {
        this.plugin.resetActiveSession();
        this.plugin.saveSettings().catch(console.error);
      },
      500,
      true
    );

    this.debouncedSaveSettings = debounce(
      () => {
        this.plugin.saveSettings().catch(console.error);
      },
      500,
      true
    );
  }

  hide(): void {
    this.debouncedSaveConnection.run();
    this.debouncedSaveSettings.run();
    super.hide();
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName('Connection').setHeading();

    new Setting(containerEl)
      .setName('QuickConnect ID')
      .setDesc(
        msg(
          'Your Synology QuickConnect ID for external/WAN synchronization.',
          '用于外网远程同步的群晖 QuickConnect ID。'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('my-nas')
          .setValue(this.plugin.settings.quickConnectId)
          .onChange((value) => {
            this.plugin.settings.quickConnectId = value.trim();
            this.debouncedSaveConnection();
          })
      );

    new Setting(containerEl)
      .setName(msg('LAN address (optional)', '局域网地址（可选）'))
      .setDesc(
        msg(
          'Local network URL (e.g. http://192.168.1.100:5000) for fast direct LAN sync.',
          '群晖内网访问地址（例如 http://192.168.1.100:5000），在局域网内可享高速直连。'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('http://192.168.1.100:5000')
          .setValue(this.plugin.settings.lanAddress)
          .onChange((value) => {
            this.plugin.settings.lanAddress = value.trim();
            this.debouncedSaveConnection();
          })
      );

    new Setting(containerEl)
      .setName(msg('DSM account', '群晖 DSM 账号'))
      .setDesc(msg('Synology DSM username.', '用于登录群晖 DSM 的用户名。'))
      .addText((text) =>
        text
          .setPlaceholder('username')
          .setValue(this.plugin.settings.account)
          .onChange((value) => {
            this.plugin.settings.account = value.trim();
            this.debouncedSaveConnection();
          })
      );

    new Setting(containerEl)
      .setName(msg('DSM password', '群晖 DSM 密码'))
      .setDesc(
        msg(
          'Password is stored locally on this device in data.json (plain text).',
          '密码仅明文保存在本机插件配置文件 data.json 中，不会上传至第三方服务器。'
        )
      )
      .addText((text) => {
        text.inputEl.type = 'password';
        text
          .setPlaceholder('••••••••')
          .setValue(this.plugin.settings.password)
          .onChange((value) => {
            this.plugin.settings.password = value;
            this.debouncedSaveConnection();
          });
      });

    new Setting(containerEl)
      .setName(msg('TOTP verification code', '两步验证码（TOTP）'))
      .setDesc(
        msg(
          'Only for accounts with 2-factor authentication enabled. Enter the current 6-digit authenticator code; it is used once at login and expires after ~30 seconds. Leave empty if this device is already trusted.',
          '仅开启了两步验证的账号需要填写。请输入当前 6 位动态验证码；该验证码仅登录时使用一次，约 30 秒后失效。若本设备已被记住为受信任设备，此项可留空。'
        )
      )
      .addText((text) => {
        text.inputEl.maxLength = 6;
        text.inputEl.inputMode = 'numeric';
        text
          .setPlaceholder('123456')
          .setValue(this.plugin.settings.otpCode)
          .onChange((value) => {
            this.plugin.settings.otpCode = value.replace(/\s+/g, '');
            this.debouncedSaveConnection();
          });
      });

    new Setting(containerEl)
      .setName(msg('Trusted device', '受信任设备'))
      .setDesc(
        this.plugin.settings.deviceId
          ? msg(
              'This device is trusted: logins reuse the saved device token instead of the TOTP code.',
              '当前设备已受信任：登录时将复用已保存的设备令牌，无需再输入动态验证码。'
            )
          : msg(
              'Not trusted yet. Log in once with a TOTP code to remember this device.',
              '尚未受信任：填写一次动态验证码并登录成功后将记住本设备。'
            )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Reset trusted device', '重置受信任设备'))
          .onClick(async () => {
            this.plugin.settings.deviceId = '';
            await this.plugin.saveSettings();
            new Notice(
              msg(
                'Trusted device reset. The next login will require a TOTP code.',
                '已清除受信任设备，下次登录需重新输入两步验证码。'
              )
            );
            this.display();
          })
      );

    new Setting(containerEl)
      .setName(msg('Remote vault path', '群晖远端目录路径'))
      .setDesc(
        msg(
          'Target directory path on Synology NAS. Changing this safely resets the sync index.',
          '群晖 NAS 上的同步目标文件夹路径。变更路径时将自动安全重置同步基准索引。'
        )
      )
      .addText((text) =>
        text
          .setPlaceholder('/homes/username/ObsidianVault')
          .setValue(this.plugin.settings.remotePath)
          .onChange((value) => {
            this.plugin.settings.remotePath = value.trim();
            this.debouncedSaveConnection();
          })
      );

    new Setting(containerEl)
      .setName(msg('Test connection', '测试连接'))
      .setDesc(
        msg(
          'Test network reachability and authentication with your NAS.',
          '检测当前网络链路与群晖账号密码鉴权是否可用。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Test connection', '测试连接'))
          .setCta()
          .onClick(async () => {
            this.debouncedSaveConnection.run();
            btn.setDisabled(true);
            btn.setButtonText(msg('Testing...', '测试中...'));
            try {
              await this.plugin.testConnection();
              new Notice(
                msg(
                  '✓ Successfully connected to Synology NAS!',
                  '✓ 已成功连接至群晖 NAS！'
                )
              );
            } catch (e: unknown) {
              const errMsg = e instanceof Error ? e.message : String(e);
              new Notice(
                msg(`✗ Connection failed: ${errMsg}`, `✗ 连接失败：${errMsg}`)
              );
            } finally {
              btn.setDisabled(false);
              btn.setButtonText(msg('Test connection', '测试连接'));
            }
          })
      );

    new Setting(containerEl).setName('Synchronization').setHeading();

    new Setting(containerEl)
      .setName(msg('Auto-sync on startup', '启动时自动同步'))
      .setDesc(
        msg(
          'Automatically synchronize files when Obsidian opens.',
          '在 Obsidian 打开并完成工作区加载后自动执行一次双向同步。'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoSyncOnStartup)
          .onChange(async (value) => {
            this.plugin.settings.autoSyncOnStartup = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(msg('Show detailed progress', '显示详细进度'))
      .setDesc(
        msg(
          'Show a live progress notice while renaming, uploading, downloading and deleting files.',
          '同步过程中通过通知实时显示重命名、上传、下载与删除进度。'
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showDetailedProgress)
          .onChange(async (value) => {
            this.plugin.settings.showDetailedProgress = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(msg('Periodic sync interval', '定时自动同步间隔'))
      .setDesc(
        msg(
          'Automatically synchronize at specified intervals.',
          '按固定时间间隔自动执行后台同步。'
        )
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption('0', msg('Disabled', '已关闭'))
          .addOption('5', msg('Every 5 minutes', '每 5 分钟'))
          .addOption('15', msg('Every 15 minutes', '每 15 分钟'))
          .addOption('30', msg('Every 30 minutes', '每 30 分钟'))
          .setValue(String(this.plugin.settings.syncIntervalMinutes || 0))
          .onChange(async (value) => {
            this.plugin.settings.syncIntervalMinutes = parseInt(value, 10);
            await this.plugin.saveSettings();
            this.plugin.setupSyncInterval();
          })
      );

    new Setting(containerEl)
      .setName(msg('Ignore patterns', '忽略规则列表'))
      .setDesc(
        msg(
          'Paths or glob patterns to ignore during sync (one per line). Supports *, **, ?; end directory rules with / or /** (e.g. archive/**).',
          '同步时跳过的路径或通配规则（每行一条）。支持 *、**、?；忽略整个目录请以 / 或 /** 结尾（如 archive/**）。'
        )
      )
      .addTextArea((text) => {
        text.inputEl.rows = 6;
        text.inputEl.cols = 40;
        text
          .setPlaceholder(
            `${this.app.vault.configDir}/**\n.git/**\n#recycle/**\n@eaDir/**\n*.tmp\n.DS_Store`
          )
          .setValue((this.plugin.settings.ignorePatterns || []).join('\n'))
          .onChange((value) => {
            this.plugin.settings.ignorePatterns = value
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
            this.debouncedSaveSettings();
          });
      });

    const snapshotHintEl = containerEl.createEl('p', {
      text: msg(
        'A sync cache is generated inside the _synology-sync folder. Do not delete this folder manually, otherwise the next sync will fall back to a full scan.',
        '系统会在 _synology-sync 目录下生成同步缓存文件，请勿手动删除该目录，否则下次同步将重新全量扫描。'
      ),
    });
    snapshotHintEl.setCssStyles({
      marginTop: '-4px',
      fontSize: 'var(--font-ui-smaller)',
      color: 'var(--text-muted)',
    });

    new Setting(containerEl)
      .setName(msg('Local snapshot', '本地快照管理'))
      .setHeading();

    new Setting(containerEl)
      .setName(msg('Generate local snapshot', '生成本地快照'))
      .setDesc(
        msg(
          'Scan this vault (system folders ignored) and write _synology-sync/.syno-tree-snapshot.json locally.',
          '遍历当前仓库（自动忽略系统目录），在本地生成 _synology-sync/.syno-tree-snapshot.json。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Generate Local Snapshot', '生成本地快照'))
          .onClick(async () => {
            btn.setDisabled(true);
            const originalText = btn.buttonEl.textContent || '';
            btn.setButtonText(msg('Generating...', '生成中...'));
            try {
              await this.plugin.generateLocalSnapshot();
              new Notice(
                msg(
                  'Local snapshot generated. Click Upload Snapshot to Cloud to overwrite the remote copy.',
                  '本地快照已生成，请点击上传按钮覆盖云端。'
                )
              );
            } catch (e: unknown) {
              const errMsg = e instanceof Error ? e.message : String(e);
              new Notice(
                msg(`Failed to generate snapshot: ${errMsg}`, `生成本地快照失败：${errMsg}`)
              );
            } finally {
              btn.setDisabled(false);
              if (originalText) btn.setButtonText(originalText);
            }
          })
      );

    new Setting(containerEl)
      .setName(msg('Upload snapshot to cloud', '上传快照至云端'))
      .setDesc(
        msg(
          'Ensure the remote _synology-sync folder and overwrite .syno-tree-snapshot.json on your NAS.',
          '确保群晖端 _synology-sync 目录存在，并覆盖上传 .syno-tree-snapshot.json。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Upload Snapshot to Cloud', '上传快照至云端'))
          .setCta()
          .onClick(async () => {
            this.plugin.appendLog('点击: 上传快照至云端');
            btn.setDisabled(true);
            const originalText = btn.buttonEl.textContent || '';
            btn.setButtonText(msg('Uploading...', '上传中...'));
            try {
              await this.plugin.uploadSnapshotToCloud();
              new Notice(msg('Cloud snapshot updated!', '云端快照已更新！'));
            } catch (e: unknown) {
              const errMsg = e instanceof Error ? e.message : String(e);
              this.plugin.appendLog(`上传快照至云端失败: ${errMsg}`);
              new Notice(
                msg(`Failed to upload snapshot: ${errMsg}`, `上传快照至云端失败：${errMsg}`)
              );
            } finally {
              btn.setDisabled(false);
              if (originalText) btn.setButtonText(originalText);
            }
          })
      );

    new Setting(containerEl)
      .setName(msg('Diff & override', '差异对比与覆盖'))
      .setHeading();

    new Setting(containerEl)
      .setName(msg('Compare local and remote', '对比本地与云端状态'))
      .setDesc(
        msg(
          'List files that exist only locally, only remotely, or differ in mtime/size. From the panel you can merge safely or force one side to win.',
          '列出本地独有、云端独有以及 mtime/size 不一致的文件，并在面板中选择安全合并或以某一端为准覆盖。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Compare Local vs Cloud', '对比本地与云端状态'))
          .setCta()
          .onClick(() => {
            this.plugin.openDiffModal();
          })
      );

    new Setting(containerEl)
      .setName(msg('Sync diagnostics log', '同步诊断日志'))
      .setDesc(
        msg(
          'Detailed log of the last sync is saved as syno-sync.log in this plugin folder.',
          '每次同步的详细过程会写入插件目录下的 syno-sync.log 文件，便于排查问题。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('View last sync log', '查看上次同步日志'))
          .onClick(async () => {
            const logText = await this.plugin.readSyncLog();
            new SyncLogModal(this.app, logText).open();
          })
      );

    new Setting(containerEl)
      .setName(msg('One-click safe recovery', '异常一键安全恢复'))
      .setDesc(
        msg(
          'Reconnect to your NAS, deduplicate local and remote conflict copies, verify file contents, and rebuild the sync baseline cleanly without changing remote folders.',
          '自动重连群晖、去重清理本机与群晖端冲突副本，并在核对内容后完成安全对齐与基线重建，无需手动修改远端目录。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Safe recovery', '一键安全恢复'))
          .onClick(() => {
            this.plugin.openRecoveryModal();
          })
      );

    new Setting(containerEl)
      .setName(msg('Live sync log', '同步实时日志'))
      .setDesc(
        msg(
          'Open the log window on demand. Syncing itself runs silently and no longer opens it automatically.',
          '按需打开实时日志弹窗。同步过程静默运行，不再自动弹出该窗口。'
        )
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Show log window', '显示日志弹窗'))
          .onClick(() => {
            new SyncProgressModal(this.app, this.plugin.syncLogs).open();
          })
      );
  }
}

export class RecoveryModal extends Modal {
  private plugin: SynologySyncPlugin;
  private rebuildRemote: boolean = false;

  constructor(app: App, plugin: SynologySyncPlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    this.setTitle(msg('One-click safe recovery', '一键安全恢复同步'));

    const localConflicts = this.plugin.countLocalConflictFiles();
    const introText =
      localConflicts > 0
        ? msg(
            `Detected ${localConflicts} conflict copies in this vault. Recovery will reconnect to your Synology NAS, deduplicate local and remote conflict copies (moving local copies to .trash and archiving remote copies to .syno-recovery-backups), verify file contents, and finish syncing without losing modified notes.`,
            `当前本机已扫描到 ${localConflicts} 个冲突副本。恢复流程会自动重连群晖、对本机与 NAS 端冲突副本智能去重（本地移入回收站 .trash，群晖端自动归档至 .syno-recovery-backups 留底），核对文件内容后完成安全对齐，绝不覆盖丢失任何修改。`
          )
        : msg(
            'Recovery will reset stale sessions, verify NAS reachability before touching local state, archive any remote conflict copies into .syno-recovery-backups, verify file contents, and rebuild a clean sync baseline.',
            '恢复流程将强制重置连接、核验群晖可达（断网绝不清空现有记录），自动扫描归档远端历史冲突副本，核对文件内容后重建同步记录并完成对齐。'
          );

    this.contentEl.createEl('p', { text: introText });

    const detailsEl = this.contentEl.createEl('details');
    detailsEl.setCssStyles({
      marginTop: '12px',
      marginBottom: '16px',
    });

    const summaryEl = detailsEl.createEl('summary', {
      text: msg(
        'Advanced: Rebuild NAS folder from this device (usually unnecessary)',
        '高级：以当前设备为准重整云端目录（一般无需开启）'
      ),
    });
    summaryEl.setCssStyles({
      cursor: 'pointer',
      color: 'var(--text-muted)',
    });

    const advancedHintEl = detailsEl.createEl('p', {
      text: msg(
        'Only enable this on your primary device with the most complete notes. Existing NAS contents are safely archived to .syno-recovery-backups/ before rebuilding cleanly from this device.',
        '仅在您确认当前这台设备上的笔记最全时开启：群晖原目录旧文件会完整移入 .syno-recovery-backups/ 留底（无需手动换远端目录），再按本机重建纯净基线。'
      ),
    });
    advancedHintEl.setCssStyles({
      display: 'none',
      padding: '8px 12px',
      marginTop: '8px',
      borderRadius: '6px',
      border: '1px solid var(--text-warning)',
      color: 'var(--text-warning)',
    });

    let confirmBtnEl!: ButtonComponent;
    const syncButtonState = () => {
      advancedHintEl.setCssStyles({
        display: this.rebuildRemote ? 'block' : 'none',
      });
      if (!confirmBtnEl) return;
      if (this.rebuildRemote) {
        confirmBtnEl
          .setButtonText(msg('Archive NAS & rebuild from this device', '归档云端并以本机重建'))
          .removeCta();
        confirmBtnEl.buttonEl.addClass('mod-warning');
      } else {
        confirmBtnEl.buttonEl.removeClass('mod-warning');
        confirmBtnEl
          .setButtonText(msg('Start safe recovery', '开始一键安全恢复'))
          .setCta();
      }
    };

    new Setting(detailsEl)
      .setName(msg('Rebuild remote folder from this device', '以本机为准重整云端目录'))
      .setDesc(
        msg(
          'Archives current NAS contents into .syno-recovery-backups and re-uploads cleanly from this vault.',
          '将当前 NAS 文件归档留底后，完全以本机当前笔记为准重新上传。'
        )
      )
      .addToggle((toggle) =>
        toggle.setValue(this.rebuildRemote).onChange((value) => {
          this.rebuildRemote = value;
          syncButtonState();
        })
      );

    new Setting(this.contentEl)
      .addButton((btn) =>
        btn.setButtonText(msg('Cancel', '取消')).onClick(() => {
          this.close();
        })
      )
      .addButton((btn) => {
        confirmBtnEl = btn;
        syncButtonState();
        btn.onClick(async () => {
          const mode = this.rebuildRemote ? 'rebuild' : 'align';
          this.close();
          await this.plugin.runSafeRecovery({ mode });
        });
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class SyncLogModal extends Modal {
  private logText: string;

  constructor(app: App, logText: string) {
    super(app);
    this.logText = logText;
  }

  onOpen(): void {
    this.setTitle(msg('Last sync log', '上次同步日志'));

    const preEl = this.contentEl.createEl('pre');
    preEl.setText(this.logText || msg('(log is empty)', '（日志为空）'));
    preEl.setCssStyles({
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      maxHeight: '60vh',
      overflowY: 'auto',
      padding: '12px',
      borderRadius: '6px',
      background: 'var(--background-secondary)',
      userSelect: 'text',
      fontSize: '12px',
    });

    new Setting(this.contentEl)
      .addButton((btn) =>
        btn
          .setButtonText(msg('Copy', '复制'))
          .setCta()
          .onClick(async () => {
            try {
              await navigator.clipboard.writeText(this.logText);
              new Notice(msg('Log copied to clipboard.', '日志已复制到剪贴板。'));
            } catch {
              new Notice(msg('Failed to copy log.', '复制日志失败。'));
            }
          })
      )
      .addButton((btn) =>
        btn.setButtonText(msg('Close', '关闭')).onClick(() => this.close())
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

