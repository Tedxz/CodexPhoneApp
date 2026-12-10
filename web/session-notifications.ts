import type { EventEnvelope, ThreadSnapshot, ThreadSummary } from '../shared/protocol';
import { SessionReminderTracker, type SessionReminder } from '../shared/session-reminders';

type NotificationStorage = Pick<Storage, 'getItem' | 'setItem'>;
export type BrowserNotificationPermission = NotificationPermission | 'unsupported';
export interface NotificationHandle {
  close(): void;
}
interface BufferedReminder {
  envelope: EventEnvelope;
  notify: boolean;
  generation: number;
}
export interface BrowserNotificationPlatform {
  permission(): BrowserNotificationPermission;
  request(): Promise<NotificationPermission>;
  show(
    title: string,
    options: NotificationOptions,
    click: () => void,
    failed: () => void,
  ): NotificationHandle;
  focus(): void;
}

export const browserNotificationPlatform: BrowserNotificationPlatform = {
  permission: () =>
    globalThis.isSecureContext && typeof Notification !== 'undefined'
      ? Notification.permission
      : 'unsupported',
  request: () => Notification.requestPermission(),
  show(title, options, click, failed) {
    const notification = new Notification(title, options);
    notification.onclick = () => {
      notification.close();
      click();
    };
    notification.onerror = failed;
    return notification;
  },
  focus: () => window.focus(),
};

export function notificationStorageKey(origin: string, targetId: string): string {
  return `codex-phone:notifications:v1:${JSON.stringify([origin, targetId])}`;
}

export interface BrowserNotificationState {
  enabled: boolean;
  permission: BrowserNotificationPermission;
  requesting: boolean;
  error: string;
}

export interface BrowserNotificationView {
  /** A successfully loaded conversation that is currently displayed. */
  threadId?: string;
  visible: boolean;
  focused: boolean;
}

const reminderLabels: Record<SessionReminder['kind'], string> = {
  completed: '回复完成',
  question: '等待回答',
  approval: '等待确认',
};
const reminderBodies: Record<SessionReminder['kind'], string> = {
  completed: 'Codex 已完成本轮回复。点击查看会话。',
  question: 'Codex 有问题需要你回答。点击打开会话。',
  approval: 'Codex 需要你确认或批准操作。点击查看请求。',
};

/** Local browser notifications only: no push subscription or background keepalive. */
export class BrowserSessionNotifications {
  private readonly tracker = new SessionReminderTracker();
  private readonly titles = new Map<string, string>();
  private readonly shown = new Map<NotificationHandle, string>();
  private readonly seeded = new Set<string>();
  private readonly initialReads = new Map<string, BufferedReminder[]>();
  private ignoredQuestions = new Map<string, Set<string>>();
  private ignoredEntries: { threadId: string; questionId: string }[] | undefined;
  private readonly scope: string;
  private readonly key: string;
  private lastSeen = '';
  private lastSeenVersion = -1;
  private enabled = false;
  private active = true;
  private generation = 0;
  private requesting = false;
  private error = '';
  private visibleThread: string | undefined;

  constructor(
    origin: string,
    targetId: string,
    private readonly storage: NotificationStorage,
    private readonly openThread: (id: string) => void,
    private readonly changed: () => void,
    private readonly platform: BrowserNotificationPlatform = browserNotificationPlatform,
  ) {
    this.scope = JSON.stringify([origin, targetId]);
    this.key = notificationStorageKey(origin, targetId);
    try {
      this.enabled = storage.getItem(this.key) === 'enabled';
      this.lastSeen = storage.getItem(`${this.key}:seen`) || '';
      if (this.lastSeen) this.tracker.restore(this.lastSeen);
      this.lastSeenVersion = this.tracker.seenVersion();
    } catch {
      this.error = '通知偏好无法读取，本次默认关闭提醒。';
      this.enabled = false;
    }
  }

  state(): BrowserNotificationState {
    return {
      enabled: this.enabled,
      permission: this.platform.permission(),
      requesting: this.requesting,
      error: this.error,
    };
  }

  activate(): void {
    this.active = true;
  }

  deactivate(): void {
    this.active = false;
    this.generation++;
    this.visibleThread = undefined;
    this.closeNotifications();
    this.titles.clear();
    this.initialReads.clear();
    this.seeded.clear();
  }

  setView(view: BrowserNotificationView): void {
    if (!this.active) return;
    this.visibleThread = view.visible && view.focused ? view.threadId : undefined;
    if (!this.visibleThread) return;
    this.closeNotifications(this.visibleThread);
    // A read that finishes after leaving the conversation must not revive reminders
    // that were already visible while the initial snapshot was loading.
    for (const entry of this.initialReads.get(this.visibleThread) || []) entry.notify = false;
  }

  /** Call only from a user click, so browsers can show the permission prompt. */
  async enable(): Promise<void> {
    if (this.requesting || !this.active) return;
    const permission = this.platform.permission();
    if (permission === 'unsupported') {
      this.error = '此浏览器或当前地址不支持系统通知，请使用 HTTPS 或原生 App。';
      this.changed();
      return;
    }
    if (permission === 'denied') {
      this.error = '通知已被浏览器阻止，请在本站的浏览器权限设置中允许通知。';
      this.changed();
      return;
    }
    const generation = this.generation;
    this.requesting = true;
    this.error = '';
    this.changed();
    try {
      const result = permission === 'granted' ? permission : await this.platform.request();
      if (!this.active || generation !== this.generation) return;
      if (result !== 'granted') {
        this.error =
          result === 'denied' ? '通知未获允许，可在浏览器站点设置中开启。' : '尚未允许通知。';
        return;
      }
      this.enabled = true;
      this.savePreference();
    } catch {
      if (this.active && generation === this.generation)
        this.error = '无法申请通知权限，请检查浏览器设置或使用原生 App。';
    } finally {
      this.requesting = false;
      this.changed();
    }
  }

  disable(): void {
    this.enabled = false;
    this.error = '';
    this.generation++;
    this.closeNotifications();
    this.savePreference();
    this.changed();
  }

  seed(snapshot: ThreadSnapshot): void {
    this.rememberThread(snapshot.thread);
    this.tracker.seed(this.scope, snapshot);
    this.seeded.add(snapshot.thread.id);
    while (this.seeded.size > 500) this.seeded.delete(this.seeded.values().next().value!);
    const buffered = this.initialReads.get(snapshot.thread.id) || [];
    this.initialReads.delete(snapshot.thread.id);
    this.persistSeen();
    for (const entry of buffered) {
      const reminders = this.tracker.replay(this.scope, entry.envelope);
      if (entry.notify && entry.generation === this.generation)
        this.deliver(entry.envelope, reminders);
    }
    this.persistSeen();
  }

  setIgnoredQuestions(entries: { threadId: string; questionId: string }[]): void {
    if (entries === this.ignoredEntries) return;
    this.ignoredEntries = entries;
    this.ignoredQuestions = new Map();
    for (const entry of entries) {
      const ignored = this.ignoredQuestions.get(entry.threadId) || new Set<string>();
      ignored.add(entry.questionId);
      this.ignoredQuestions.set(entry.threadId, ignored);
    }
  }

  beginSnapshot(threadId: string): void {
    if (this.seeded.has(threadId) || this.initialReads.has(threadId)) return;
    this.initialReads.set(threadId, []);
    while (this.initialReads.size > 20) {
      const oldest = this.initialReads.keys().next().value!;
      this.snapshotFailed(oldest);
    }
  }

  snapshotFailed(threadId: string): void {
    const buffered = this.initialReads.get(threadId) || [];
    this.initialReads.delete(threadId);
    // Subscription replay cannot be dated without its snapshot; do not alert old requests.
    for (const entry of buffered) this.tracker.replay(this.scope, entry.envelope);
    this.persistSeen();
  }

  observe(envelope: EventEnvelope): void {
    if (!this.active) return;
    if (envelope.event.type === 'thread.changed') this.rememberThread(envelope.event.thread);
    const questionThread =
      envelope.event.type === 'request.pending'
        ? envelope.event.request.threadId
        : envelope.event.type === 'item.updated' && envelope.event.item.questions?.length
          ? envelope.event.threadId
          : undefined;
    const buffered = questionThread ? this.initialReads.get(questionThread) : undefined;
    if (buffered) {
      buffered.push({
        envelope,
        notify:
          this.enabled &&
          this.platform.permission() === 'granted' &&
          questionThread !== this.visibleThread,
        generation: this.generation,
      });
      if (buffered.length > 100) this.tracker.replay(this.scope, buffered.shift()!.envelope);
      return;
    }
    const reminders = this.tracker.observe(this.scope, envelope);
    // Events received while disabled are still seen, so enabling never replays a backlog.
    this.persistSeen();
    this.deliver(envelope, reminders);
  }

  private deliver(envelope: EventEnvelope, reminders: SessionReminder[]): void {
    if (!this.active || !this.enabled || this.platform.permission() !== 'granted') return;
    const event = envelope.event;
    if (
      event.type === 'item.updated' &&
      event.item.questions?.length &&
      event.item.questions.every((question) =>
        this.ignoredQuestions.get(event.threadId)?.has(question.id),
      )
    )
      return;
    for (const reminder of reminders) this.publish(reminder);
  }

  private publish(reminder: SessionReminder): void {
    if (reminder.threadId === this.visibleThread) return;
    const generation = this.generation;
    const title = (this.titles.get(reminder.threadId) || 'Codex 会话')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .slice(0, 80);
    const fail = () => {
      if (!this.active || generation !== this.generation) return;
      this.error = '浏览器未能显示系统通知。移动浏览器可改用原生 App；请检查系统通知权限。';
      this.changed();
    };
    try {
      const handle = this.platform.show(
        `${title} · ${reminderLabels[reminder.kind]}`,
        { body: reminderBodies[reminder.kind], tag: `codex-phone:${this.scope}:${reminder.id}` },
        () => {
          if (!this.active || !this.enabled || generation !== this.generation) return;
          this.closeNotifications(reminder.threadId);
          this.platform.focus();
          this.openThread(reminder.threadId);
        },
        fail,
      );
      this.shown.set(handle, reminder.threadId);
      while (this.shown.size > 20) {
        const first = this.shown.keys().next().value!;
        first.close();
        this.shown.delete(first);
      }
    } catch {
      fail();
    }
  }

  private rememberThread(thread: ThreadSummary): void {
    const { id, title } = thread;
    if (thread.isSubagent === true || thread.source === 'subAgent') this.closeNotifications(id);
    this.titles.delete(id);
    this.titles.set(id, title);
    while (this.titles.size > 500) this.titles.delete(this.titles.keys().next().value!);
  }

  private savePreference(): void {
    try {
      this.storage.setItem(this.key, this.enabled ? 'enabled' : 'disabled');
    } catch {
      this.error = '通知偏好仅在本页生效，未能保存到浏览器。';
    }
  }

  private persistSeen(): void {
    const version = this.tracker.seenVersion();
    if (version === this.lastSeenVersion) return;
    const seen = this.tracker.dump();
    this.lastSeenVersion = version;
    if (seen === this.lastSeen) return;
    this.lastSeen = seen;
    try {
      this.storage.setItem(`${this.key}:seen`, seen);
    } catch {
      this.lastSeenVersion = -1;
      this.error = '未能保存通知记录，重新打开浏览器后可能重复提醒。';
      this.changed();
    }
  }

  private closeNotifications(threadId?: string): void {
    for (const [notification, shownThread] of this.shown) {
      if (threadId !== undefined && threadId !== shownThread) continue;
      notification.close();
      this.shown.delete(notification);
    }
  }
}
