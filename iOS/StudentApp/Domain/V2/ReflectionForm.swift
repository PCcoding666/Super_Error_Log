import Foundation

// 原题复盘只使用学生亲自输入或上次提交的内容。
struct ReflectionForm: Equatable {
  private(set) var summary: String = ""
  private(set) var attemptState: String?
  private(set) var cause: String?
  private(set) var masteryFeeling: Int?
  private var previous: V2ReflectionRecord?

  var usesPreviousSummary: Bool { previous?.summary == summary }
  var usesPreviousAttemptState: Bool { attemptState != nil && attemptState == previous?.attemptState }
  var usesPreviousCause: Bool { cause != nil && cause == previous?.cause }

  static let summaryLimit = 60
  static let answerLimit = 300

  /// 选项全集：接口说明 §4 原文，不得改写。
  static let attemptStateOptions = V2ReflectionText.attemptStates
  static let causeOptions = V2ReflectionText.causes
  static let masteryOptions = V2ReflectionText.masteryFeelings

  init() {}

  init(record: V2ReflectionRecord) {
    previous = record
    summary = record.summary ?? ""
    attemptState = record.attemptState
    cause = record.cause
  }

  mutating func editSummary(_ text: String) { summary = text }

  mutating func selectAttemptState(_ value: String) { attemptState = value }

  mutating func selectCause(_ value: String) { cause = value }

  mutating func selectMasteryFeeling(_ value: Int) {
    guard (0...3).contains(value) else { return }
    masteryFeeling = value
  }

  // MARK: - 归纳字数（首尾空白不计）

  var trimmedSummary: String {
    summary.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  var summaryLength: Int {
    trimmedSummary.count
  }

  var summaryIsValid: Bool {
    summaryLength <= ReflectionForm.summaryLimit
  }

  // MARK: - 提交判定

  var canSubmit: Bool {
    attemptState != nil && cause != nil && masteryFeeling != nil && summaryIsValid
  }

  /// "还差什么"的中文提示。
  var missingHints: [String] {
    var hints: [String] = []
    if attemptState == nil { hints.append("还没选做题状态") }
    if cause == nil { hints.append("还没选错因") }
    if masteryFeeling == nil { hints.append("还没选现在的把握") }
    if !summaryIsValid { hints.append("归纳超过 \(ReflectionForm.summaryLimit) 字了，删短一点") }
    return hints
  }

  /// 组装提交内容；不完整返回 nil。学生留空时也传空串，以免服务器采用旧建议。
  func submission() -> V2ReflectionSubmission? {
    guard canSubmit, let attemptState, let cause, let masteryFeeling else { return nil }
    return V2ReflectionSubmission(
      attemptState: attemptState,
      cause: cause,
      masteryFeeling: masteryFeeling,
      summary: trimmedSummary)
  }

  // MARK: - 追问回答字数（1–300，首尾空白不计）

  static func isValidAnswer(_ text: String) -> Bool {
    let length = text.trimmingCharacters(in: .whitespacesAndNewlines).count
    return length >= 1 && length <= answerLimit
  }

  /// 剩余可写字数（可以为负，表示超出）。
  static func answerRemaining(_ text: String) -> Int {
    answerLimit - text.trimmingCharacters(in: .whitespacesAndNewlines).count
  }
}
