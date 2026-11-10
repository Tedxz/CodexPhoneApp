import { ServerEntry, TargetEntry } from '../state/AppStore';
import { connectionOverviewLabel, machineOverviewStatus, MachineOverviewStatus } from '../model/MachineOverview';
import { CARD_BACKGROUND, GREEN, HAIRLINE, INK, MUTED, RADIUS_CARD } from './Theme';

// Stable ForEach keys retain these components. ObjectLink subscribes each row
// to its own model so a late poll result updates it without rebuilding a list.
@Component
struct TargetCard {
  @ObjectLink server: ServerEntry;
  @ObjectLink target: TargetEntry;
  onChoose: (serverId: string, targetId: string) => void = () => {};

  private status(): MachineOverviewStatus {
    return machineOverviewStatus(this.target, !!this.server.profile.cookie && !this.server.error);
  }

  build() {
    Row({ space: 12 }) {
      Image(this.target.kind === 'ssh' ? $r('app.media.target_remote') : $r('app.media.target_local'))
        .width(36).height(36).padding(6).objectFit(ImageFit.Contain).accessibilityLevel('no')
      Column({ space: 4 }) {
        Text(this.target.name).fontSize(17).fontWeight(FontWeight.Medium).fontColor(INK)
          .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(`${this.target.kind === 'ssh' ? '远程' : '本地'} · ${this.status().label}`)
          .fontSize(12).fontColor(this.status().connected ? GREEN : MUTED).maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      Image($r('app.media.target_chevron')).width(16).height(16).accessibilityLevel('no')
    }.padding({ left: 16, right: 16, top: 14, bottom: 14 }).width('100%').constraintSize({ minHeight: 76 })
      .backgroundColor(CARD_BACKGROUND).borderRadius(RADIUS_CARD)
      .onClick(() => this.onChoose(this.server.profile.id, this.target.id))
      .accessibilityText(`${this.server.profile.name}，${this.target.name}，${this.status().label}`)
  }
}

@Component
export struct ServerCard {
  @ObjectLink entry: ServerEntry;
  onManage: (id: string) => void = () => {};
  onChoose: (serverId: string, targetId: string) => void = () => {};

  private statusLabel(): string {
    return connectionOverviewLabel(!!this.entry.profile.cookie, !!this.entry.error,
      this.entry.loading, this.entry.targets.length);
  }

  build() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Text(this.entry.profile.name).fontSize(13).fontWeight(FontWeight.Medium).fontColor(MUTED)
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
        Button({ type: ButtonType.Circle }) {
          Image($r('app.media.browser_settings')).width(22).height(22).accessibilityLevel('no')
        }.width(44).height(44).padding(0).backgroundColor(CARD_BACKGROUND)
          .border({ width: 0.5, color: HAIRLINE })
          .accessibilityText(`管理连接：${this.entry.profile.name}`)
          .onClick(() => this.onManage(this.entry.profile.id))
      }.width('100%')
      if (this.statusLabel()) {
        Row({ space: 8 }) {
          if (this.entry.loading && this.entry.targets.length === 0 && !this.entry.error && this.entry.profile.cookie) {
            LoadingProgress().width(16).height(16).color(MUTED).accessibilityLevel('no')
          }
          Text(this.statusLabel()).fontSize(12).fontColor(MUTED).layoutWeight(1)
          if (!this.entry.profile.cookie) {
            Button('重新配对').height(44).fontSize(13).fontColor(GREEN).backgroundColor(Color.Transparent)
              .onClick(() => this.onManage(this.entry.profile.id))
          }
        }.width('100%').padding({ left: 4, right: 4 })
      }
      ForEach(this.entry.targets, (target: TargetEntry) => {
        TargetCard({ server: this.entry, target: target, onChoose: this.onChoose })
      }, (target: TargetEntry) => target.id)
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
}
