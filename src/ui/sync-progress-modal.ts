import { App, Modal, Notice, Setting } from 'obsidian';
import { msg } from '../i18n';

export class SyncProgressModal extends Modal {
  private logLines: string[];
  private textareaEl: HTMLTextAreaElement | null = null;
  private onClosed?: () => void;

  constructor(app: App, logLines: string[], onClosed?: () => void) {
    super(app);
    this.logLines = [...logLines];
    this.onClosed = onClosed;
  }

  onOpen(): void {
    this.setTitle(msg('Live sync progress', '实时同步进度'));
    this.modalEl.setCssStyles({
      width: '100%',
      maxWidth: '720px',
    });

    const textarea = this.contentEl.createEl('textarea');
    textarea.readOnly = true;
    textarea.spellcheck = false;
    textarea.setCssStyles({
      width: '100%',
      height: '60vh',
      boxSizing: 'border-box',
      resize: 'vertical',
      fontFamily: 'var(--font-monospace)',
      fontSize: '12px',
      lineHeight: '1.5',
      background: '#111111',
      color: '#e6e6e6',
      border: '1px solid var(--background-modifier-border)',
      borderRadius: '6px',
      padding: '10px',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      overflow: 'auto',
    });
    this.textareaEl = textarea;
    textarea.value = this.logLines.join('\n');
    window.requestAnimationFrame(() => this.scrollToBottom());

    new Setting(this.contentEl)
      .addButton((btn) =>
        btn
          .setButtonText(msg('Copy all logs', '复制全部日志'))
          .onClick(async () => {
            try {
              await navigator.clipboard.writeText(textarea.value);
              new Notice(msg('Logs copied to clipboard.', '日志已复制到剪贴板。'));
            } catch {
              new Notice(msg('Failed to copy logs.', '复制日志失败。'));
            }
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText(msg('Close', '关闭'))
          .setCta()
          .onClick(() => this.close())
      );
  }

  updateLog(text: string): void {
    if (!this.textareaEl) return;
    this.textareaEl.value = text;
    this.scrollToBottom();
  }

  private scrollToBottom(): void {
    if (!this.textareaEl) return;
    this.textareaEl.scrollTop = this.textareaEl.scrollHeight;
  }

  onClose(): void {
    this.textareaEl = null;
    this.contentEl.empty();
    try {
      this.onClosed?.();
    } catch (err: unknown) {
      console.warn('[SynologySync] Progress modal onClosed handler failed:', err);
    }
  }
}
