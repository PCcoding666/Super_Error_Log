import Foundation

// T6c：主页与修改面板的学生可见文案（纯逻辑）。
// 文案中文、直白；未知状态不猜，显示「状态更新中」。

enum LoopText {
  /// 观察记录种类 → 展示名（evidence 的 observations[].kind）。
  static func observationKind(_ kind: String) -> String {
    switch kind {
    case "student_work": "你的作答"
    case "correction": "订正"
    case "teacher_note": "老师批注"
    case "reference_answer": "参考答案"
    default: "识别记录"
    }
  }

  /// 已收录的错题无需状态提示，包括曾经参加旧练习的题目。
  static func cardStatus(_ status: V2ItemStatus) -> String? {
    switch status {
    case .captured, .needsReview, .unknown: "状态更新中"
    case .archivedNotWorthReview: "已移出"
    case .readyForReflection, .eligibleForReview, .scheduled, .packetGenerated,
      .attempted, .needsRecheck, .temporarilyMastered, .stablyMastered: nil
    }
  }

  /// 服务器允许学生移出已收录的题目，包括历史练习中的题。
  static func canDiscard(_ status: V2ItemStatus) -> Bool {
    switch status {
    case .readyForReflection, .eligibleForReview, .scheduled, .packetGenerated,
      .attempted, .needsRecheck, .temporarilyMastered, .stablyMastered: true
    case .captured, .needsReview, .archivedNotWorthReview, .unknown: false
    }
  }
}
