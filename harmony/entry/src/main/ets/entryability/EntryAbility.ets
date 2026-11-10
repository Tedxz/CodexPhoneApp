import { UIAbility, Configuration, ConfigurationConstant, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { captureNotificationWant } from '../transport/SessionNotifications';

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | undefined = undefined;
  private windowVersion: number = 0;
  private appearancePending: boolean = false;
  private appearanceWindow: window.Window | undefined = undefined;

  onCreate(want: Want): void {
    captureNotificationWant(want);
  }
  onNewWant(want: Want): void {
    captureNotificationWant(want);
    this.context.eventHub.emit('codex:notification');
  }
  onWindowStageCreate(stage: window.WindowStage): void {
    const version = ++this.windowVersion;
    try {
      stage.loadContent('pages/Index', (error) => {
        if (version !== this.windowVersion) return;
        if (error.code) {
          hilog.error(0, 'CodexPhone', 'Unable to load app page: %{public}d', error.code);
          return;
        }
        try {
          this.mainWindow = stage.getMainWindowSync();
          // Follow the system; setColorMode requires an already loaded window.
          try {
            this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
          } catch {
            hilog.warn(0, 'CodexPhone', 'Unable to follow system color mode.');
          }
          void this.applyWindowAppearance();
        } catch {
          hilog.warn(0, 'CodexPhone', 'Unable to get the app window.');
        }
      });
    } catch {
      hilog.error(0, 'CodexPhone', 'Unable to create app page.');
    }
  }
  private async applyWindowAppearance(): Promise<void> {
    const mainWindow = this.mainWindow;
    if (!mainWindow) return;
    this.appearancePending = true;
    if (this.appearanceWindow === mainWindow) return;
    this.appearanceWindow = mainWindow;
    try {
      // Serialize changes so a slower old theme cannot overwrite the latest one.
      while (this.appearancePending && mainWindow === this.mainWindow) {
        this.appearancePending = false;
        try {
          const color = this.context.resourceManager.getColorSync($r('app.color.text_primary').id);
          const contentColor = `#${(color >>> 0).toString(16).padStart(8, '0')}`;
          // Content can draw behind the gesture bar in either appearance.
          await mainWindow.setWindowSystemBarProperties({
            statusBarColor: '#00000000',
            statusBarContentColor: contentColor,
            enableStatusBarAnimation: false,
            navigationBarColor: '#00000000',
            navigationBarContentColor: contentColor,
            enableNavigationBarAnimation: false
          });
        } catch {
          hilog.warn(0, 'CodexPhone', 'Unable to apply system bar appearance.');
        }
      }
    } finally {
      if (this.appearanceWindow === mainWindow) this.appearanceWindow = undefined;
    }
  }
  onConfigurationUpdate(_configuration: Configuration): void {
    void this.applyWindowAppearance();
  }
  onWindowStageDestroy(): void {
    this.windowVersion++;
    this.mainWindow = undefined;
    this.appearanceWindow = undefined;
    this.appearancePending = false;
  }
  onForeground(): void {
    void this.applyWindowAppearance();
    this.context.eventHub.emit('codex:foreground');
  }
  onBackground(): void {
    this.context.eventHub.emit('codex:background');
  }
}
