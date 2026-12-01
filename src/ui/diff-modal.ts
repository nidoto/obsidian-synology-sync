import { App, Modal, Setting } from 'obsidian';
import type SynologySyncPlugin from '../main';
import { msg } from '../i18n';
import { SimpleDiffResult } from '../sync/simple-diff';

const MAX_LISTED_ENTRIES = 50;

interface ConfirmOptions {
  message: string;
  confirmText: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
}

export class DiffModal extends Modal {
  private plugin: SynologySyncPlugin;
  private confirmModal: ConfirmActionModal | null = null;

  constructor(app: App, plugin: SynologySyncPlugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    this.setTitle(msg('Local vs remote diff', '本地与云端差异对比'));
    this.modalEl.setCssStyles({ width: '100%', maxWidth: '760px' });
    this.contentEl.empty();
    this.contentEl.createEl('p', {
      text: msg(
        'Fetching file lists and comparing...',
        '正在获取双端文件列表并对比...'
      ),
    });
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const { plan, remoteSource, indexMismatch } = await this.plugin.buildDiffPreview();
      this.renderPlan(plan, remoteSource, indexMismatch);
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e);
      this.contentEl.empty();
      this.contentEl.createEl('p', {
        text: msg(`Compare failed: ${errMsg}`, `对比失败：${errMsg}`),
        cls: 'mod-warning',
      });
      new Setting(this.contentEl).addButton((btn) =>
        btn.setButtonText(msg('Close', '关闭')).setCta().onClick(() => this.close())
      );
    }
  }

  private renderPlan(
    plan: SimpleDiffResult,
    remoteSource: 'snapshot' | 'list',
    indexMismatch: boolean
  ): void {
    this.contentEl.empty();

    if (indexMismatch) {
      const warningEl = this.contentEl.createEl('p', {
        text: msg(
          'Unrecorded local changes detected; forced a full rescan.',
          '检测到本地文件变更未记录，已强制重新扫描。'
        ),
      });
      warningEl.setCssStyles({
        color: 'var(--text-warning)',
        fontWeight: '600',
      });
    }

    const total = plan.localOnly.length + plan.remoteOnly.length + plan.different.length;
    const sourceText =
      remoteSource === 'snapshot'
        ? msg('cloud snapshot', '云端快照')
        : msg('full remote scan', '全量远端扫描');

    if (total === 0) {
      this.contentEl.createEl('p', {
        text: msg(
          'Local and remote are identical.',
          '本地与云端完全一致，没有差异。'
        ),
      });
    } else {
      const statsEl = this.contentEl.createEl('ul');
      statsEl.createEl('li', {
        text: msg(`Local only: ${plan.localOnly.length}`, `本地独有：${plan.localOnly.length} 个`),
      });
      statsEl.createEl('li', {
        text: msg(`Remote only: ${plan.remoteOnly.length}`, `云端独有：${plan.remoteOnly.length} 个`),
      });
      statsEl.createEl('li', {
        text: msg(`Different: ${plan.different.length}`, `内容不同（mtime/size）：${plan.different.length} 个`),
      });
      this.contentEl.createEl('p', {
        text: msg(`Remote listing source: ${sourceText}`, `远端列表来源：${sourceText}`),
        cls: 'setting-item-description',
      });

      const rows: Array<{ kind: string; path: string }> = [
        ...plan.localOnly.map((item) => ({ kind: msg('local only', '本地独有'), path: item.path })),
        ...plan.remoteOnly.map((item) => ({ kind: msg('remote only', '云端独有'), path: item.path })),
        ...plan.different.map((item) => ({ kind: msg('different', '内容不同'), path: item.path })),
      ];

      const listEl = this.contentEl.createEl('ul');
      listEl.setCssStyles({
        maxHeight: '40vh',
        overflowY: 'auto',
        margin: '8px 0',
        paddingLeft: '20px',
        fontFamily: 'var(--font-monospace)',
        fontSize: '12px',
        lineHeight: '1.6',
      });
      for (const row of rows.slice(0, MAX_LISTED_ENTRIES)) {
        listEl.createEl('li', { text: `[${row.kind}] ${row.path}` });
      }
      if (rows.length > MAX_LISTED_ENTRIES) {
        listEl.createEl('li', {
          text: msg(
            `...and ${rows.length - MAX_LISTED_ENTRIES} more (not shown)`,
            `……另有 ${rows.length - MAX_LISTED_ENTRIES} 项未显示`
          ),
        });
      }
    }

    new Setting(this.contentEl)
      .addButton((btn) =>
        btn
          .setButtonText(msg('Merge (safe)', '合并（安全模式）'))
          .onClick(() => this.close())
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Local wins', '以本地为准覆盖云端'))
          .setCta()
          .onClick(() => this.confirmOverride('local'))
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Remote wins', '以云端为准覆盖本地'))
          .onClick(() => this.confirmOverride('remote'))
      )
      .addButton((btn) =>
        btn.setButtonText(msg('Close', '关闭')).onClick(() => this.close())
      );
  }

  private confirmOverride(mode: 'local' | 'remote'): void {
    const message =
      mode === 'local'
        ? msg(
            'Warning: this clears extra files on the NAS and uploads all local files. Continue?',
            '警告：将清空云端多余文件，全量上传本地，确定吗？'
          )
        : msg(
            'Warning: this clears local unsynced files and downloads all remote files. Continue?',
            '警告：将清空本地未同步文件，全量下载云端，确定吗？'
          );

    this.openConfirm({
      message,
      confirmText:
        mode === 'local' ? msg('Override remote', '覆盖云端') : msg('Override local', '覆盖本地'),
      danger: true,
      onConfirm: async () => {
        await this.plugin.runForceOverride(mode);
      },
    });
  }

  private openConfirm(options: ConfirmOptions): void {
    this.confirmModal = new ConfirmActionModal(this.app, {
      ...options,
      onConfirm: async () => {
        this.confirmModal = null;
        this.close();
        await options.onConfirm();
      },
    });
    this.confirmModal.open();
  }

  onClose(): void {
    try {
      this.confirmModal?.close();
    } catch {
      // Best-effort: the confirmation modal may already be closed
    }
    this.confirmModal = null;
    this.contentEl.empty();
  }
}

export class ConfirmActionModal extends Modal {
  private options: ConfirmOptions;

  constructor(app: App, options: ConfirmOptions) {
    super(app);
    this.options = options;
  }

  onOpen(): void {
    this.setTitle(msg('Please confirm', '请确认'));
    this.contentEl.createEl('p', { text: this.options.message });

    new Setting(this.contentEl)
      .addButton((btn) =>
        btn.setButtonText(msg('Cancel', '取消')).onClick(() => this.close())
      )
      .addButton((btn) => {
        btn.setButtonText(this.options.confirmText).setCta();
        if (this.options.danger) {
          btn.buttonEl.addClass('mod-warning');
        }
        btn.onClick(async () => {
          this.close();
          try {
            await this.options.onConfirm();
          } catch (e: unknown) {
            console.error('[SynologySync] Confirmed action failed:', e);
          }
        });
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
