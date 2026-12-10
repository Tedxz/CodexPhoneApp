import { common, Want, wantAgent } from '@kit.AbilityKit';
import { notificationManager } from '@kit.NotificationKit';
import { preferences } from '@kit.ArkData';
import { BusinessError } from '@kit.BasicServicesKit';
import { EventEnvelope, ThreadSnapshot } from '../model/Protocol';
import { SessionReminder, SessionReminderTracker } from '../model/SessionReminders';

export interface NotificationDestination { serverId: string; targetId: string; threadId: string }
interface NotificationEntry { key: string; id: number }
interface NotificationRegistry { nextId: number; entries: NotificationEntry[] }
interface PendingPublication { destinationKey: string; cancelled: boolean }
let pendingDestination: NotificationDestination | undefined = undefined;

export function captureNotificationWant(want: Want): void {
  const params = want.parameters;
  const server = params?.codexNotificationServer;
  const target = params?.codexNotificationTarget;
  const thread = params?.codexNotificationThread;
  if (typeof server !== 'string' || typeof target !== 'string' || typeof thread !== 'string' ||
    !server || !target || !thread || server.length > 256 || target.length > 256 || thread.length > 256) return;
  pendingDestination = { serverId: server, targetId: target, threadId: thread };
}

export function takeNotificationDestination(): NotificationDestination | undefined {
  const destination = pendingDestination;
  pendingDestination = undefined;
  return destination;
}

function messageId(key: string): string {
  let first = 2166136261;
  let second = 5381;
  for (let index = 0; index < key.length; index++) {
    first = Math.imul(first ^ key.charCodeAt(index), 16777619);
    second = Math.imul(second, 33) ^ key.charCodeAt(index);
  }
  return `codex-${(first >>> 0).toString(16)}-${(second >>> 0).toString(16)}`;
}

function destinationKey(destination: NotificationDestination): string {
  return JSON.stringify([destination.serverId, destination.targetId, destination.threadId]);
}

function matchesDestination(entry: NotificationEntry, destination: NotificationDestination): boolean {
  try {
    const parts = JSON.parse(entry.key) as string[];
    return Array.isArray(parts) && parts[0] === JSON.stringify([destination.serverId, destination.targetId]) &&
      parts[1] === destination.threadId;
  } catch { return false; }
}

export class SessionNotifications {
  enabled: boolean = true;
  authorized: boolean = false;
  ready: boolean = false;
  message: string = '';
  onChange: () => void = () => {};
  private context: common.UIAbilityContext | undefined = undefined;
  private prefs: preferences.Preferences | undefined = undefined;
  private tracker: SessionReminderTracker = new SessionReminderTracker();
  private persistedSeen: string = '';
  private persistedSeenVersion: number = -1;
  private writes: Promise<void> = Promise.resolve();
  private publications: Promise<void> = Promise.resolve();
  private pendingPublications: PendingPublication[] = [];
  private registry: NotificationRegistry = { nextId: 1000, entries: [] };
  private slotReady: boolean = false;

  async initialize(context: common.UIAbilityContext): Promise<void> {
    if (this.ready) return;
    this.context = context;
    try {
      this.prefs = await preferences.getPreferences(context, 'codex_phone_notifications');
      this.enabled = await this.prefs.get('reminders.enabled', true) !== false;
      const seen = await this.prefs.get('reminders.seen', '');
      if (typeof seen === 'string') this.tracker.restore(seen);
      this.persistedSeen = this.tracker.dump();
      this.persistedSeenVersion = this.tracker.seenVersion();
      const registry = await this.prefs.get('reminders.registry', '');
      if (typeof registry === 'string' && registry) {
        try {
          const parsed = JSON.parse(registry) as NotificationRegistry;
          if (Number.isInteger(parsed.nextId) && parsed.nextId >= 1000 && parsed.nextId < 2147483000 && Array.isArray(parsed.entries)) {
            this.registry = { nextId: parsed.nextId, entries: parsed.entries.filter((entry: NotificationEntry) =>
              typeof entry.key === 'string' && entry.key.length <= 2048 && Number.isInteger(entry.id) && entry.id >= 1000 && entry.id <= parsed.nextId).slice(-20) };
          }
        } catch { /* Invalid local registry starts empty. */ }
      }
    } catch { this.message = '提醒设置暂未读取，重启后的去重可能受影响。'; }
    this.ready = true;
    await this.refreshPermission();
  }

  async refreshPermission(): Promise<void> {
    try { this.authorized = await notificationManager.isNotificationEnabled(); }
    catch { this.authorized = false; this.message = '暂时无法读取系统通知权限。'; }
    this.onChange();
  }

  async enable(): Promise<void> {
    if (!this.context) return;
    this.enabled = true;
    this.message = '';
    await this.savePreference();
    try {
      if (!await notificationManager.isNotificationEnabled()) await notificationManager.requestEnableNotification(this.context);
    } catch { this.message = '通知权限尚未开启，可在系统通知设置中打开。'; }
    await this.refreshPermission();
    if (!this.authorized && !this.message) this.message = '通知权限尚未开启，可在系统通知设置中打开。';
    this.onChange();
  }

  async disable(): Promise<void> {
    this.enabled = false;
    this.message = '';
    await this.savePreference();
    this.onChange();
  }

  async openSettings(): Promise<void> {
    if (!this.context) return;
    try { await notificationManager.openNotificationSettings(this.context); }
    catch { this.message = '无法打开系统通知设置，请在设置中搜索 Codex 随行。'; }
    await this.refreshPermission();
  }

  private async savePreference(): Promise<void> {
    const enabled = this.enabled;
    this.writes = this.writes.then(async () => {
      if (!this.prefs) return;
      await this.prefs.put('reminders.enabled', enabled);
      await this.prefs.flush();
    }).catch(() => { this.message = '提醒偏好尚未保存，重启后请核对设置。'; this.onChange(); });
    await this.writes;
  }

  private persistSeen(): Promise<void> {
    const version = this.tracker.seenVersion();
    if (version === this.persistedSeenVersion) return this.writes;
    const seen = this.tracker.dump();
    this.persistedSeenVersion = version;
    if (seen === this.persistedSeen) return this.writes;
    this.persistedSeen = seen;
    this.writes = this.writes.then(async () => {
      if (!this.prefs) return;
      await this.prefs.put('reminders.seen', seen);
      await this.prefs.flush();
    }).catch(() => {
      this.persistedSeen = '';
      this.persistedSeenVersion = -1;
      this.message = '提醒去重记录尚未保存，重启后可能重复提醒。';
      this.onChange();
    });
    return this.writes;
  }

  private persistRegistry(): Promise<void> {
    const registry = JSON.stringify(this.registry);
    this.writes = this.writes.then(async () => {
      if (!this.prefs) return;
      await this.prefs.put('reminders.registry', registry);
      await this.prefs.flush();
    }).catch(() => { this.message = '通知记录尚未保存。'; this.onChange(); });
    return this.writes;
  }

  clearThread(destination: NotificationDestination): Promise<void> {
    if (!this.ready) return Promise.resolve();
    const key = destinationKey(destination);
    // Invalidate now, including tasks which have not started or are awaiting a WantAgent.
    for (const pending of this.pendingPublications) {
      if (pending.destinationKey === key) pending.cancelled = true;
    }
    // A system publish already in flight must settle before its ID is canceled.
    this.publications = this.publications.then(async () => {
      const entries = this.registry.entries.filter((entry: NotificationEntry) => matchesDestination(entry, destination));
      let changed = false;
      for (const entry of entries) {
        try {
          await notificationManager.cancel(entry.id);
        } catch (caught) {
          // Tapping a notification may already have dismissed it. That is a successful clear.
          if ((caught as BusinessError).code !== 1600007) {
            // Retain failed entries so another open or a restart can retry cancellation.
            this.message = '部分会话通知暂未清除，下次打开会话时将重试。';
            this.onChange();
            continue;
          }
        }
        this.registry.entries = this.registry.entries.filter((item: NotificationEntry) => item.id !== entry.id);
        changed = true;
      }
      if (changed) await this.persistRegistry();
    }).catch(() => { this.message = '会话通知暂未清除。'; this.onChange(); });
    return this.publications;
  }

  seed(scope: string, snapshot: ThreadSnapshot): void {
    if (!this.ready) return;
    this.tracker.seed(scope, snapshot);
    void this.persistSeen();
  }

  observe(scope: string, envelope: EventEnvelope, destination: NotificationDestination,
    sessionTitle: string, current: () => boolean, replay: boolean = false): void {
    if (!this.ready) return;
    const reminders = replay ? this.tracker.replay(scope, envelope) : this.tracker.observe(scope, envelope);
    const persisted = this.persistSeen();
    // Keep deduplication current while disabled, so enabling does not replay old work.
    if (!this.enabled || !this.authorized || !reminders.length) return;
    for (const reminder of reminders) {
      const routed: NotificationDestination = { serverId: destination.serverId, targetId: destination.targetId, threadId: reminder.threadId };
      const pending: PendingPublication = { destinationKey: destinationKey(routed), cancelled: false };
      this.pendingPublications.push(pending);
      const active = (): boolean => !pending.cancelled && current();
      this.publications = this.publications.then(async () => {
        try {
          await persisted;
          if (!active() || !this.enabled) return;
          await this.publish(scope, reminder, routed, sessionTitle, active);
        } finally {
          this.pendingPublications = this.pendingPublications.filter((item: PendingPublication) => item !== pending);
        }
      }).catch(() => { this.message = '系统通知未能发出，请检查通知设置。'; this.onChange(); });
    }
  }

  async test(destination: NotificationDestination): Promise<void> {
    if (!this.enabled || !this.authorized) { this.message = '请先开启通知提醒并允许系统通知。'; this.onChange(); return; }
    const reminder: SessionReminder = { id: `test:${Date.now()}`, threadId: destination.threadId, kind: 'completed' };
    this.publications = this.publications.then(async () => {
      const published = await this.publish(JSON.stringify([destination.serverId, destination.targetId]), reminder, destination, '', () => true, true);
      this.message = published ? '测试通知已提交，声音和振动遵循系统设置。' : '系统通知权限未开启，测试通知未发送。';
    }).catch(() => { this.message = '测试通知未能发出，请检查系统通知设置。'; });
    await this.publications;
    this.onChange();
  }

  private async publish(scope: string, reminder: SessionReminder, destination: NotificationDestination,
    sessionTitle: string, current: () => boolean, test: boolean = false): Promise<boolean> {
    if (!this.context || !this.enabled || !current()) return false;
    this.authorized = await notificationManager.isNotificationEnabled();
    this.onChange();
    if (!this.authorized || !this.enabled || !current()) return false;
    if (!this.slotReady) {
      // SERVICE_INFORMATION is LEVEL_HIGH; system notification settings control sound/vibration/DND.
      await notificationManager.addSlot(notificationManager.SlotType.SERVICE_INFORMATION);
      this.slotReady = true;
    }
    const key = JSON.stringify([scope, reminder.threadId, test ? 'test' : reminder.kind]);
    let entry = this.registry.entries.find((item: NotificationEntry) => item.key === key);
    if (!entry) {
      if (this.registry.nextId >= 2147483000) this.registry.nextId = 1000;
      entry = { key: key, id: ++this.registry.nextId };
      this.registry.entries.push(entry);
      if (this.registry.entries.length > 20) {
        const oldest = this.registry.entries.shift();
        if (oldest) await notificationManager.cancel(oldest.id).catch(() => {});
      }
    }
    const agent = await wantAgent.getWantAgent({
      wants: [{ bundleName: this.context.abilityInfo.bundleName, abilityName: 'EntryAbility',
        parameters: { codexNotificationServer: destination.serverId, codexNotificationTarget: destination.targetId,
          codexNotificationThread: destination.threadId } }],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: entry.id,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    });
    const title = test ? 'Codex 随行 · 测试提醒' : reminder.kind === 'completed' ? 'Codex 回复已完成' :
      reminder.kind === 'question' ? 'Codex 需要你的回答' : 'Codex 需要你的批准';
    const text = test ? '通知已开启，点击可返回当前会话。' : `${sessionTitle ? sessionTitle.slice(0, 100) + ' · ' : ''}点击查看会话`;
    if (!this.enabled || !current()) return false;
    // Reserve the ID before the OS accepts a notification, so a cold launch can clear it.
    await this.persistRegistry();
    if (!this.enabled || !current()) return false;
    await notificationManager.publish({ id: entry.id, appMessageId: messageId(JSON.stringify([scope, reminder.id])),
      notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION, isAlertOnce: false,
      tapDismissed: true, wantAgent: agent, content: { notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: { title: title, text: text } } });
    return true;
  }
}
