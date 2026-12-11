import Foundation

// 「现在处在一周的哪段、今天的步骤、下一步按钮」全部由这个纯函数从现有状态算出来。
// 输入来自配对与连接状态、周视图、本机照片与识别任务，
// 不新增任何持久化字段；「跳过」只在本次打开内记在内存里（由调用方传入）。
// 练习（选题/说说为什么错/打印/录结果/看结果）已整体下线：清单只剩拍卷子与勾错题两步，
// 复盘改从题目详情进入，不再占清单步骤。

/// 下一步按钮与清单行能做的事。视图层把它翻译成导航或主页上的现有动作（拍照、勾选面板、上传）。
enum NextStepAction: Hashable, Sendable {
  /// 未配对：打开扫码页。
  case scan
  /// 授权失效 / 版本不一致：先清凭据，再打开扫码页。
  case rescan
  /// 拍照（真机打开系统相机；没有相机的设备打开相册）。
  case capture
  /// 「这周没发卷子，跳过」：只记在内存里。
  case skipShoot
  /// 照片还在手机上：上传（第一次会先弹上传说明）。
  case uploadPending
  /// 打开某张照片的勾选面板。
  case openPick(taskID: UUID)
  /// 回到今天（首页）。
  case goHome

  /// 界面稳定标识用的短名（`next-step-secondary-<key>`、`today-step-…`）。
  var key: String {
    switch self {
    case .scan: "scan"
    case .rescan: "rescan"
    case .capture: "capture"
    case .skipShoot: "skipShoot"
    case .uploadPending: "upload"
    case .openPick: "openPick"
    case .goHome: "goHome"
    }
  }

  /// 是否要连服务器才能做（没联网 / 服务器忙 / 连不上时变灰）。拍照与「跳过」只在手机上。
  var needsServer: Bool {
    switch self {
    case .capture, .skipShoot, .goHome, .scan, .rescan: false
    default: true
    }
  }
}

/// 底部固定的下一步按钮：上面一行小字，下面一个主按钮，旁边可有次要按钮。
/// 主按钮可以没有（清单全做完时有意不给主按钮）。
struct NextStepModel: Equatable, Sendable {
  struct Choice: Equatable, Sendable {
    let title: String
    let systemImage: String?
    let action: NextStepAction
  }

  let caption: String
  let primary: Choice?
  /// 主按钮可不可点（等待 AI 或没联网时不可点）。
  let isEnabled: Bool
  /// 等待 AI：主按钮带转圈、不可点。
  let isWaiting: Bool
  let secondary: [Choice]

  init(caption: String, primary: Choice?, isEnabled: Bool = true, isWaiting: Bool = false, secondary: [Choice] = []) {
    self.caption = caption
    self.primary = primary
    self.isEnabled = isEnabled
    self.isWaiting = isWaiting
    self.secondary = secondary
  }
}

enum WeekPlan {

  // MARK: - 常量（试用后可调）

  /// 每步大约几分钟（估计值，试用后按真实耗时校准）。
  static func minutes(_ kind: StepKind) -> Int {
    switch kind {
    case .shoot: 2
    case .pick: 3
    }
  }

  // MARK: - 输入

  enum StepKind: String, CaseIterable, Hashable, Sendable {
    case shoot, pick
  }

  enum Connection: Equatable, Sendable {
    /// 正常（含「等待检查」「正在检查」）。
    case ok
    case unpaired, unauthorized, incompatible
    case offline, busy, failed
  }

  /// 一张还没走完识别流程的本机照片（已识别完成的看周视图里的 photos）。
  struct LocalPhoto: Equatable, Sendable {
    enum State: Equatable, Sendable {
      /// 还在手机上，没上传（等同意或等连接）。
      case notUploaded
      case uploading
      /// AI 正在找题 / 读题。
      case finding
      /// 这页没有批改痕迹，要他自己勾。
      case needsPick
      /// 没认出来（整张或部分）；不挡路。
      case failed
    }
    /// 「第几张」（按导入顺序）。
    let number: Int
    let taskID: UUID?
    /// 已上传时的识别任务 ID（用来和周视图的 photos 去重）。
    let jobID: String?
    let state: State
  }

  struct Input: Equatable, Sendable {
    var connection: Connection
    /// 周视图的 ISO 周（如 2026-W41）；nil = 还没取到（也没有缓存）。
    var weekKey: String?
    /// 周视图里本周已登记的照片（识别任务 ID）。
    var weekPhotoJobIDs: [String]
    /// 本周错题数（周视图 items）。
    var weekItemCount: Int
    /// 还没走完识别流程的本机照片。
    var localPhotos: [LocalPhoto]
    /// 本次打开里点过的「跳过」（只在内存里）。
    var skipped: Set<StepKind>
  }

  // MARK: - 输出

  enum ConnectReason: Equatable, Sendable { case unpaired, unauthorized, incompatible }

  enum Stage: Equatable, Sendable {
    /// 规则 0：先连上（不显示步骤）。
    case connect(ConnectReason)
    /// 周视图还没取到：只说正在读取 / 没联网。
    case loading
    /// 本周清单：拍卷子 → 勾出做错的题。
    case checklist
  }

  struct Step: Equatable, Sendable {
    let kind: StepKind
    let title: String
    /// 标题下一句：没做时是说明 / 进行中的说法，做完时是完成的说法。
    let detail: String
    /// 这一句的语气色：gray 说明，blue AI 在干活，orange 要你处理，green 好了。
    let tone: CardTone
    /// 做完了但要提醒的一句（橙字，如「1 张没认出来」）。
    let warning: String?
    let isDone: Bool
    let isOptional: Bool
    let minutes: Int
    /// 点这一行去哪（做完的也能点回去看）；nil = 这一行没有可去的页面。
    let action: NextStepAction?
  }

  struct Result: Equatable, Sendable {
    let stage: Stage
    let steps: [Step]
    /// 第一个没做完的步骤（「现在做这个」）。
    let currentIndex: Int?
    let next: NextStepModel?

    var totalMinutes: Int { steps.reduce(0) { $0 + $1.minutes } }
    /// 清单头：「今天大约 5 分钟，一共 2 步」。
    var header: String { "今天大约 \(totalMinutes) 分钟，一共 \(steps.count) 步" }
  }

  // MARK: - 规则（从上往下，命中即停）

  static func make(_ input: Input) -> Result {
    switch input.connection {
    case .unpaired: return connect(.unpaired)
    case .unauthorized: return connect(.unauthorized)
    case .incompatible: return connect(.incompatible)
    default: break
    }
    guard input.weekKey != nil else {
      return Result(stage: .loading, steps: [], currentIndex: nil, next: nil)
    }
    let steps = buildSteps(input)
    let currentIndex = steps.firstIndex { !$0.isDone }
    let next = currentIndex.map { stepNext(steps: steps, index: $0, input: input) }
    return gate(Result(stage: .checklist, steps: steps, currentIndex: currentIndex, next: next),
      connection: input.connection)
  }

  // MARK: - 规则 0

  private static func connect(_ reason: ConnectReason) -> Result {
    let primary: NextStepModel.Choice = switch reason {
    case .unpaired: .init(title: "扫码连接", systemImage: "qrcode.viewfinder", action: .scan)
    case .unauthorized: .init(title: "重新扫码", systemImage: "qrcode.viewfinder", action: .rescan)
    case .incompatible: .init(title: "扫新的二维码", systemImage: "qrcode.viewfinder", action: .rescan)
    }
    return Result(stage: .connect(reason), steps: [], currentIndex: nil,
      next: NextStepModel(caption: "这一步要大人帮一下", primary: primary))
  }

  // MARK: - 步骤（拍卷子 → 勾出做错的题）

  private static func buildSteps(_ input: Input) -> [Step] {
    let registered = Set(input.weekPhotoJobIDs)
    // 本周的照片：周视图里已登记的 + 本机还没走完流程、也还没登记进周视图的。
    let unregisteredLocal = input.localPhotos.filter { photo in photo.jobID.map { !registered.contains($0) } ?? true }
    let photoCount = registered.count + unregisteredLocal.count
    var steps: [Step] = []

    // 1. 拍这周的卷子
    let shootDone = photoCount > 0 || input.skipped.contains(.shoot)
    steps.append(Step(kind: .shoot, title: "拍这周的卷子",
      detail: shootDone ? (photoCount > 0 ? "已拍 \(photoCount) 张" : "这周没拍卷子") : "整页拍，一页一张",
      tone: shootDone ? .green : .gray, warning: nil, isDone: shootDone, isOptional: false,
      minutes: minutes(.shoot), action: .capture))

    // 2. 勾出做错的题
    steps.append(pickStep(input, photoCount: photoCount))
    return steps
  }

  private static func pickStep(_ input: Input, photoCount: Int) -> Step {
    let photos = input.localPhotos
    let needsPick = photos.filter { $0.state == .needsPick }
    let notUploaded = photos.filter { $0.state == .notUploaded }
    let working = photos.filter { $0.state == .uploading || $0.state == .finding }
    let failed = photos.filter { $0.state == .failed }
    let found = "找到 \(input.weekItemCount) 道错题"
    let failedWarning = failed.isEmpty ? nil : "\(failed.count) 张没认出来"
    let title = "勾出做错的题"
    let desc = "有红叉的题 AI 自己找；没批改的页要你勾"

    func make(_ detail: String, _ tone: CardTone, done: Bool, warning: String? = nil, action: NextStepAction?) -> Step {
      Step(kind: .pick, title: title, detail: detail, tone: tone, warning: warning, isDone: done,
        isOptional: false, minutes: minutes(.pick), action: action)
    }

    if photoCount == 0 {
      let done = input.skipped.contains(.shoot)
      return make(done ? "这周没有新卷子" : desc, done ? .green : .gray, done: done, action: nil)
    }
    if let first = needsPick.first {
      return make("第 \(first.number) 张要你勾", .orange, done: false,
        action: first.taskID.map { .openPick(taskID: $0) })
    }
    if !notUploaded.isEmpty {
      return make("\(notUploaded.count) 张还没上传", .orange, done: false, action: .uploadPending)
    }
    if !working.isEmpty {
      return make("AI 正在找题（\(working.count) 张）", .blue, done: false, action: nil)
    }
    // 没认出来的照片不挡路：这一行算完成，橙字写明。
    return make(found, .green, done: true, warning: failedWarning, action: nil)
  }

  // MARK: - 下一步按钮

  private static func stepNext(steps: [Step], index: Int, input: Input) -> NextStepModel {
    let step = steps[index]
    let caption = "第 \(index + 1) 步，共 \(steps.count) 步 · 大约 \(step.minutes) 分钟"
    switch step.kind {
    case .shoot:
      return NextStepModel(caption: caption,
        primary: .init(title: "拍第一页", systemImage: "camera", action: .capture),
        secondary: [.init(title: "这周没发卷子，跳过", systemImage: nil, action: .skipShoot)])
    case .pick:
      switch step.action {
      case .openPick(let taskID):
        let number = input.localPhotos.first { $0.taskID == taskID }?.number ?? 1
        return NextStepModel(caption: caption,
          primary: .init(title: "勾第 \(number) 张", systemImage: "checklist", action: .openPick(taskID: taskID)))
      case .uploadPending:
        return NextStepModel(caption: "照片还在手机上，传上去 AI 才能找题",
          primary: .init(title: "上传照片", systemImage: "icloud.and.arrow.up", action: .uploadPending))
      default:
        // 等 AI 找题：主按钮不可点。
        return NextStepModel(
          caption: "大约 1–2 分钟。找好了这里会变成下一步",
          primary: .init(title: "AI 正在找题…", systemImage: nil, action: .goHome),
          isEnabled: false, isWaiting: true)
      }
    }
  }

  // MARK: - 没联网 / 服务器忙 / 连不上（「被挡」）

  /// 需要服务器的主按钮变灰并换说明；需要服务器的次要按钮收起，只在手机上的保留。
  static func gate(_ result: Result, connection: Connection) -> Result {
    guard let next = result.next else { return result }
    let note: String
    switch connection {
    case .offline: note = "没联网，连上后再继续"
    case .busy: note = "服务器有点忙，过一会儿再试"
    case .failed: note = "连不上服务器，连上后再继续"
    default: return result
    }
    let secondary = next.secondary.filter { !$0.action.needsServer }
    // 等 AI 找题时没联网，AI 那边也等不到结果：同样变灰、换说明。
    let primaryBlocked = next.primary.map { $0.action.needsServer || next.isWaiting } ?? false
    let gated: NextStepModel
    if primaryBlocked {
      gated = NextStepModel(caption: note, primary: next.primary, isEnabled: false, isWaiting: false, secondary: secondary)
    } else if secondary != next.secondary {
      gated = NextStepModel(caption: next.caption, primary: next.primary,
        isEnabled: next.isEnabled, isWaiting: next.isWaiting, secondary: secondary)
    } else {
      return result
    }
    return Result(stage: result.stage, steps: result.steps, currentIndex: result.currentIndex, next: gated)
  }

  // MARK: - 本机照片归类（与主页「照片进度」同一套判断）

  /// 一张本机照片现在处在哪一段；nil = 已经走完（识别完成、没有要他处理的），或已被他从照片进度里移除。
  static func localState(task: LocalRecognitionTask?, uploading: Bool) -> LocalPhoto.State? {
    guard let task else { return .notUploaded }
    guard let job = task.job else { return uploading ? .uploading : .notUploaded }
    if job.status == "completed" || job.status == "partial" {
      if task.dismissedFromProgress != true, PhotoFailurePlan.plan(for: task) != nil { return .failed }
      if PhotoPickReminder.showsNoMarksRow(task) { return .needsPick }
      return nil
    }
    if job.status == "failed" || job.status == "interrupted" {
      return task.dismissedFromProgress == true ? nil : .failed
    }
    // 识别中，或未知 / 待更新状态：都按「AI 在干活」算，不误报完成。
    return .finding
  }
}
