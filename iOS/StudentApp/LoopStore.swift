import Foundation
import Observation

// LoopStore——错题本闭环的界面状态（纯逻辑，不含界面；docs/mobile-v2-api.md 为唯一接口依据）。
// 服务器是记录源，本机磁盘缓存只用于离线时显示「上次看到的内容」并标注为缓存。
// 不写任何日志；错误文案只用服务器返回的中文 message 或通用连接提示。
// 练习（选题/打印/回传/回报）与设置已整体下线，相关状态与接口随之移除。

/// 「生成修改建议」的一次点击：clientRequestId 是幂等键，同一次点击的重试复用同一个。
private struct PendingCorrectionRequest: Equatable, Sendable {
  let instruction: String
  let method: V2CorrectionMethod
  let clientRequestId: String
}

/// 离线缓存形状（loop-cache.json）：周视图与保存时间。
/// 练习已整体下线：旧缓存里的练习/设置/回报键解码时自然忽略（不迁移、不删数据），
/// 下次刷新成功后按新形状落盘。不缓存学生的追问回答与 AI 归纳。
private struct LoopCacheSnapshot: Codable {
  var week: V2WeekView?
  var savedAt: Date
}

@MainActor @Observable
final class LoopStore {
  /// 复盘状态机：idle → asking → waitingAnswer → summarizing → confirming → submitting → done。
  /// 有第二轮问题时回到 waitingAnswer；任一步失败回到上一个稳定状态并设置 lastError。
  enum ReflectionPhase: Equatable, Sendable {
    case idle
    case asking
    case waitingAnswer(question: String, turn: Int)
    case summarizing
    case confirming(summary: String?, suggestedCause: String?, suggestedAttemptState: String?)
    case submitting
    case done
  }

  private var client: V2Client?
  /// 客户端代次：updateClient 换客户端时 +1，进行中的异步流程落地前比对代次，
  /// 旧客户端的迟到响应一律丢弃（不复活已清除的进行中状态）。
  private var generation = 0
  private let cacheDirectory: URL

  private(set) var week: V2WeekView?
  /// 周视图刷新失败分类（离线/服务暂不可用/配对失效/未知），复用 TaskPresentation.classifyRefreshIssue。
  private(set) var weekIssue: RefreshIssue?
  /// 最近一次失败的服务器中文文案（或通用连接提示）。
  private(set) var lastError: String?
  private struct RemovedCard {
    var card: V2ItemCard
    let index: Int
    /// A missing week identifies a card removed from the backlog.
    let week: String?
  }
  private var removedCards: [String: RemovedCard] = [:]
  var discardedItems: [V2ItemCard] { removedCards.values.map(\.card) }

  private(set) var reflectionPhase: ReflectionPhase = .idle
  private(set) var evidence: V2Evidence?
  private(set) var proposal: V2CorrectionProposal?
  /// 修改接口 409（revision 冲突）后给学生的提示。
  private(set) var proposalNotice: String?
  /// AI 只反问、没有给出修改时的反问文案：界面回到输入区（保留学生已输入）补充后再生成。
  private(set) var clarifyPrompt: String?
  /// 修改已生效的显式信号：接受/直改成功一次 +1（界面据此关闭修改面板，
  /// 不再靠「识别结果变成空」推断——成功后识别结果会保留并重取最新）。
  private(set) var correctionAppliedCount = 0

  private(set) var isShowingCache = false
  private(set) var cacheSavedAt: Date?

  /// 会调用模型的动作进行中标记（界面据此禁用按钮；进行中重复调用直接返回）。
  private(set) var isBusyReflection = false
  private(set) var isBusyProposal = false
  private(set) var isBusyApply = false
  /// 上次「生成修改建议」失败是否属于连接失败（没有收到服务器回应）：
  /// 界面只在此时提供原样重试（retryProposal 复用同一 clientRequestId）；
  /// 收到了服务器回应（含 502/429）则重试必须走 proposeCorrection 换新的请求标识。
  private(set) var proposalRetryable = false

  /// 正在说为什么错的那道题（界面据此判断状态机属于哪一道，不把上一道的「说完了」当成这一道的）。
  private(set) var reflectionItemID: String?
  private var evidenceItemID: String?
  private var pendingProposal: PendingCorrectionRequest?
  private var cropDownloads: [String: Task<URL, Error>] = [:]

  private static let genericConnectionText = "暂时连不上学习服务。请检查连接后重试。"

  init(client: V2Client?, cacheDirectory: URL) {
    self.client = client
    self.cacheDirectory = cacheDirectory
    loadCache()
  }

  // MARK: - 客户端切换与错误清除

  /// 配对变化后换上新客户端（nil = 未配对）：
  /// 清掉与旧服务相关的进行中状态（复盘、修改）；已显示的数据保留并标为缓存，
  /// 直到下一次刷新成功。旧客户端的迟到响应由代次守卫丢弃。
  func updateClient(_ client: V2Client?) {
    generation += 1
    self.client = client
    removedCards.removeAll()
    for (_, download) in cropDownloads { download.cancel() }
    cropDownloads = [:]
    reflectionPhase = .idle
    reflectionItemID = nil
    evidence = nil
    evidenceItemID = nil
    proposal = nil
    pendingProposal = nil
    proposalNotice = nil
    clarifyPrompt = nil
    proposalRetryable = false
    isBusyReflection = false
    isBusyProposal = false
    isBusyApply = false
    if week != nil {
      isShowingCache = true
    }
  }

  /// 界面关掉错误提示时调用。
  func clearError() { lastError = nil }

  // MARK: - 周视图

  func refreshWeek() async {
    guard let client else { return }
    let requestGeneration = generation
    do {
      let updated = try await client.week()
      guard requestGeneration == generation else { return }
      week = updated
      weekIssue = nil
      persistCache()
    } catch {
      // 失败保留旧数据，只更新失败分类。
      guard requestGeneration == generation else { return }
      weekIssue = TaskPresentation.classifyRefreshIssue(error)
    }
  }

  // MARK: - 不是错题 / 恢复（成功后就地更新本地列表）

  func discard(itemID: String) async {
    guard let client else { return }
    let requestGeneration = generation
    do {
      _ = try await client.discard(itemId: itemID)
      guard requestGeneration == generation, let current = week else { return }
      var items = current.items
      var backlog = current.backlog
      if let index = items.firstIndex(where: { $0.id == itemID }) {
        removedCards[itemID] = RemovedCard(card: items.remove(at: index), index: index, week: current.week)
      } else if let index = backlog.firstIndex(where: { $0.id == itemID }) {
        removedCards[itemID] = RemovedCard(card: backlog.remove(at: index), index: index, week: nil)
      }
      week = current.with(items: items, backlog: backlog)
      persistCache()
    } catch {
      if requestGeneration == generation { lastError = Self.errorText(error) }
    }
  }

  func restore(itemID: String) async {
    guard let client else { return }
    let requestGeneration = generation
    do {
      let change = try await client.restore(itemId: itemID)
      guard requestGeneration == generation, let current = week else { return }
      let removed = removedCards.removeValue(forKey: itemID)
      if let existing = (current.items + current.backlog).first(where: { $0.id == itemID }) {
        applyUpdatedCard(existing.with(status: change.status))
        return
      }
      guard let removed else { await refreshWeek(); return }
      var items = current.items
      var backlog = current.backlog
      let restored = removed.card.with(status: change.status)
      if removed.week == current.week {
        items.insert(restored, at: min(removed.index, items.count))
      } else {
        backlog.insert(restored, at: min(removed.index, backlog.count))
      }
      week = current.with(items: items, backlog: backlog)
      persistCache()
    } catch {
      if requestGeneration == generation { lastError = Self.errorText(error) }
    }
  }

  // MARK: - 复盘状态机

  func startReflection(itemID: String) async {
    guard let client, !isBusyReflection else { return }
    isBusyReflection = true
    let requestGeneration = generation
    defer {
      if requestGeneration == generation { isBusyReflection = false }
    }
    reflectionItemID = itemID
    reflectionPreviousRecord = nil
    reflectionPhase = .asking
    do {
      let card = week?.items.first { $0.id == itemID } ?? week?.backlog.first { $0.id == itemID }
      if let card, card.status != .readyForReflection {
        let detail = try await client.reflectionDetail(itemId: itemID)
        guard requestGeneration == generation else { return }
        if let record = detail.reflection {
          reflectionPreviousRecord = record
          reflectionPhase = .confirming(summary: nil, suggestedCause: nil, suggestedAttemptState: nil)
          return
        }
      }
      let question = try await client.askReflection(itemId: itemID)
      guard requestGeneration == generation else { return }
      reflectionPhase = .waitingAnswer(question: question.question, turn: question.turn)
    } catch RecognitionClientError.server(status: 409, _) {
      // T6d：追问已结束（最多两轮）——不报错停住，读复盘详情进入确认页。
      guard requestGeneration == generation else { return }
      await recoverEndedFollowup(itemID: itemID, client: client, generation: requestGeneration)
    } catch {
      guard requestGeneration == generation else { return }
      reflectionPhase = .idle
      lastError = Self.errorText(error)
    }
  }

  func answerFollowup(_ text: String) async {
    guard let client, !isBusyReflection, let itemID = reflectionItemID,
      case .waitingAnswer(let question, let turn) = reflectionPhase else { return }
    isBusyReflection = true
    let requestGeneration = generation
    reflectionPhase = .summarizing
    do {
      let result = try await client.answerReflection(itemId: itemID, answer: text)
      guard requestGeneration == generation else { return }
      if let secondQuestion = result.secondQuestion {
        // 有第二轮问题时回到 waitingAnswer。
        reflectionPhase = .waitingAnswer(question: secondQuestion, turn: result.turn + 1)
      } else {
        // 归纳失败时三个建议字段为 nil：进入手选。
        reflectionPhase = .confirming(summary: result.summary,
          suggestedCause: result.suggestedCause, suggestedAttemptState: result.suggestedAttemptState)
      }
    } catch {
      guard requestGeneration == generation else { return }
      reflectionPhase = .waitingAnswer(question: question, turn: turn)
      lastError = Self.errorText(error)
    }
    isBusyReflection = false
  }

  func submitReflection(attemptState: String, cause: String, masteryFeeling: Int, summary: String?) async {
    guard let client, !isBusyReflection, let itemID = reflectionItemID,
      case .confirming(let confirmedSummary, let suggestedCause, let suggestedAttemptState) = reflectionPhase
    else { return }
    isBusyReflection = true
    let requestGeneration = generation
    reflectionPhase = .submitting
    do {
      let record = try await client.submitReflection(itemId: itemID,
        submission: V2ReflectionSubmission(attemptState: attemptState, cause: cause,
          masteryFeeling: masteryFeeling, summary: summary))
      guard requestGeneration == generation else { return }
      reflectionPhase = .done
      applyReflectionResult(itemID: itemID, status: record.status)
    } catch {
      guard requestGeneration == generation else { return }
      reflectionPhase = .confirming(summary: confirmedSummary,
        suggestedCause: suggestedCause, suggestedAttemptState: suggestedAttemptState)
      lastError = Self.errorText(error)
    }
    isBusyReflection = false
  }

  /// 提交成功后更新对应题卡的状态（周视图）。
  private func applyReflectionResult(itemID: String, status: V2ItemStatus?) {
    guard let status else { return }
    if let current = week {
      var items = current.items
      var backlog = current.backlog
      var changed = false
      if let index = items.firstIndex(where: { $0.id == itemID }) {
        items[index] = items[index].with(status: status); changed = true
      }
      if let index = backlog.firstIndex(where: { $0.id == itemID }) {
        backlog[index] = backlog[index].with(status: status); changed = true
      }
      if changed { week = current.with(items: items, backlog: backlog) }
    }
    persistCache()
  }

  // MARK: - 修改识别结果

  func loadEvidence(itemID: String) async {
    guard let client else { return }
    if evidenceItemID != itemID {
      // 换题：先清空旧结果，避免载入期间短暂显示上一题的内容。同题重载保留（不闪空）。
      evidence = nil
      proposal = nil
      pendingProposal = nil
      proposalNotice = nil
      clarifyPrompt = nil
    }
    do {
      evidence = try await client.evidence(itemId: itemID)
      evidenceItemID = itemID
      proposal = nil
      pendingProposal = nil
      proposalNotice = nil
      clarifyPrompt = nil
    } catch { lastError = Self.errorText(error) }
  }

  /// 每次「生成建议」生成新的 clientRequestId（UUID）；连接失败后的原样重试走 retryProposal 复用同一个。
  func proposeCorrection(instruction: String, method: V2CorrectionMethod) async {
    guard let evidence, let itemID = evidenceItemID, !isBusyProposal else { return }
    let request = PendingCorrectionRequest(instruction: instruction, method: method,
      clientRequestId: UUID().uuidString)
    pendingProposal = request
    proposalRetryable = false
    await sendProposal(request, itemID: itemID, revision: evidence.revision)
  }

  /// 连接失败（没有收到服务器回应）后的原样重试：复用上次的指令与 clientRequestId
  /// （服务器幂等，不重复调用模型）。收到了服务器回应的失败不得走这里。
  func retryProposal() async {
    guard proposalRetryable, let request = pendingProposal, let itemID = evidenceItemID,
      let evidence, !isBusyProposal else { return }
    await sendProposal(request, itemID: itemID, revision: evidence.revision)
  }

  private func sendProposal(_ request: PendingCorrectionRequest, itemID: String, revision: Int) async {
    guard let client, !isBusyProposal else { return }
    isBusyProposal = true
    clarifyPrompt = nil
    let requestGeneration = generation
    do {
      let proposal = try await client.proposeCorrection(itemId: itemID, instruction: request.instruction,
        method: request.method, revision: revision, clientRequestId: request.clientRequestId)
      guard requestGeneration == generation else { return }
      if proposal.changes.isEmpty, let clarify = proposal.clarify, !clarify.isEmpty {
        // AI 只反问、没有给出修改：不出「接受修改」，反问交回输入区（学生已输入保留）补充后再生成。
        self.proposal = nil
        clarifyPrompt = clarify
      } else {
        self.proposal = proposal
        clarifyPrompt = nil
      }
      proposalNotice = nil
      proposalRetryable = false
    } catch V2ClientError.revisionConflict {
      guard requestGeneration == generation else { return }
      proposalRetryable = false
      await refreshEvidenceAfterConflict(itemID: itemID, client: client)
    } catch {
      guard requestGeneration == generation else { return }
      lastError = Self.errorText(error)
      // 只有连接失败（没有收到服务器回应）才可原样重试；服务器回了话（含 502/429）必须换新请求标识。
      proposalRetryable = Self.isConnectionFailure(error)
    }
    isBusyProposal = false
  }

  /// 连接失败判定：传输层错误（未收到服务器任何回应）。
  private static func isConnectionFailure(_ error: Error) -> Bool {
    if case RecognitionClientError.networkFailure = error { return true }
    if case RecognitionClientError.service = error { return true }
    return false
  }

  func acceptProposal() async {
    guard let client, let proposal, let itemID = evidenceItemID, !isBusyApply else { return }
    isBusyApply = true
    let requestGeneration = generation
    do {
      let acceptance = try await client.acceptCorrection(itemId: itemID,
        proposalId: proposal.proposalId, revision: proposal.revision)
      guard requestGeneration == generation else { return }
      applyUpdatedCard(acceptance.card)
      self.proposal = nil
      pendingProposal = nil
      proposalNotice = nil
      clarifyPrompt = nil
      correctionAppliedCount += 1
      // 成功后保留并更新为最新识别结果（服务器已返回新版本号），详情页随之刷新。
      await refetchEvidence(itemID: itemID, client: client, generation: requestGeneration)
    } catch V2ClientError.revisionConflict {
      guard requestGeneration == generation else { return }
      await refreshEvidenceAfterConflict(itemID: itemID, client: client)
    } catch {
      guard requestGeneration == generation else { return }
      lastError = Self.errorText(error)
    }
    isBusyApply = false
  }

  func applyDirect(changes: [V2CorrectionChange]) async {
    guard let client, let evidence, let itemID = evidenceItemID, !isBusyApply else { return }
    isBusyApply = true
    let requestGeneration = generation
    do {
      let acceptance = try await client.correctDirectly(itemId: itemID, revision: evidence.revision, changes: changes)
      guard requestGeneration == generation else { return }
      applyUpdatedCard(acceptance.card)
      self.proposal = nil
      pendingProposal = nil
      proposalNotice = nil
      clarifyPrompt = nil
      correctionAppliedCount += 1
      // 成功后保留并更新为最新识别结果，详情页随之刷新。
      await refetchEvidence(itemID: itemID, client: client, generation: requestGeneration)
    } catch V2ClientError.revisionConflict {
      guard requestGeneration == generation else { return }
      await refreshEvidenceAfterConflict(itemID: itemID, client: client)
    } catch {
      guard requestGeneration == generation else { return }
      lastError = Self.errorText(error)
    }
    isBusyApply = false
  }

  /// 修改接口 409（顶层带 revision）：用新 revision 重新取识别结果，提示学生再看一眼；不自动重放。
  private func refreshEvidenceAfterConflict(itemID: String, client: V2Client) async {
    proposal = nil
    clarifyPrompt = nil
    do {
      evidence = try await client.evidence(itemId: itemID)
      proposalNotice = "内容已更新，请再看一眼。"
    } catch { lastError = Self.errorText(error) }
  }

  /// 接受/直改成功后重取识别结果（新版本号与内容）；失败只记错误，已生效的修改不回滚。
  private func refetchEvidence(itemID: String, client: V2Client, generation requestGeneration: Int) async {
    do {
      let fresh = try await client.evidence(itemId: itemID)
      guard requestGeneration == generation else { return }
      evidence = fresh
    } catch {
      guard requestGeneration == generation else { return }
      lastError = Self.errorText(error)
    }
  }

  /// 接受/直改成功后用返回的卡片更新本地列表。
  private func applyUpdatedCard(_ card: V2ItemCard) {
    if let current = week {
      var items = current.items
      var backlog = current.backlog
      var changed = false
      if let index = items.firstIndex(where: { $0.id == card.id }) { items[index] = card; changed = true }
      if let index = backlog.firstIndex(where: { $0.id == card.id }) { backlog[index] = card; changed = true }
      if changed { week = current.with(items: items, backlog: backlog) }
    }
    removedCards[card.id]?.card = card
    persistCache()
  }

  // MARK: - 图片

  /// 整题裁图的本地文件：有缓存直接返回；没有则取字节写入缓存目录。并发同一张图只下载一次。
  /// T6g：两种图分开缓存——题干小图 `Crops/<id>.jpg`，整题大图 `Crops/<id>-full.jpg`；
  /// 并发去重按「题目 + 种类」。
  func cropFileURL(itemID: String, scope: V2CropScope = .question) async -> URL? {
    let suffix = scope == .full ? "-full" : ""
    let url = cacheDirectory.appendingPathComponent("Crops/\(itemID)\(suffix).jpg")
    if FileManager.default.fileExists(atPath: url.path) { return url }
    let downloadKey = itemID + suffix
    if let inFlight = cropDownloads[downloadKey] {
      return try? await inFlight.value
    }
    guard let client else { return nil }
    let download = Task {
      let data = try await client.crop(itemId: itemID, scope: scope)
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try data.write(to: url, options: .atomic)
      try StudyPersistence.excludeFromBackup(url)
      return url
    }
    cropDownloads[downloadKey] = download
    defer { cropDownloads[downloadKey] = nil }
    // 取缩略图失败只返回 nil，不写 lastError：离线时每张缩略图都会顶掉真正的错误提示。
    return try? await download.value
  }

  // MARK: - 离线缓存

  private var cacheFileURL: URL { cacheDirectory.appendingPathComponent("loop-cache.json") }

  /// 启动时先读缓存显示；缓存损坏时忽略并删除，不阻塞启动。
  private func loadCache() {
    guard let data = try? Data(contentsOf: cacheFileURL) else { return }
    do {
      let cache = try RecognitionCodec.decoder().decode(LoopCacheSnapshot.self, from: data)
      week = cache.week
      cacheSavedAt = cache.savedAt
      isShowingCache = cache.week != nil
    } catch {
      try? FileManager.default.removeItem(at: cacheFileURL)
    }
  }

  /// 联网刷新成功后更新缓存（原子写入、排除备份）。
  private func persistCache() {
    let cache = LoopCacheSnapshot(week: week, savedAt: Date())
    do {
      try FileManager.default.createDirectory(at: cacheDirectory, withIntermediateDirectories: true)
      try JSONEncoder().encode(cache).write(to: cacheFileURL, options: .atomic)
      try StudyPersistence.excludeFromBackup(cacheFileURL)
      cacheSavedAt = cache.savedAt
      isShowingCache = false
    } catch {
      // 缓存写失败不阻塞功能。
    }
  }

  /// 错误文案：服务器的中文 message 或通用连接提示。
  private static func errorText(_ error: Error) -> String {
    if let clientError = error as? RecognitionClientError {
      return clientError.errorDescription ?? genericConnectionText
    }
    if case V2ClientError.revisionConflict(let message, _) = error { return message }
    return genericConnectionText
  }

  // MARK: - 追问复盘辅助

  /// 复盘详情里已有的复盘记录（§3.20），作为确认页「上次的选择」初始值；无则 nil。
  private(set) var reflectionPreviousRecord: V2ReflectionRecord?

  /// 「跳过追问，直接选」：仅在等待回答时有效，直接进入确认页（三项建议为空）。
  /// 不调用模型；学生已输入的回答文字由视图层保留。
  func skipFollowup() {
    guard case .waitingAnswer = reflectionPhase else { return }
    reflectionPhase = .confirming(summary: nil, suggestedCause: nil, suggestedAttemptState: nil)
  }

  /// 发起追问遇到 409「追问已结束（最多两轮），请提交复盘。」的恢复路径：
  /// 读复盘详情（§3.20），用最近一次 AI 建议进入确认页；已有复盘记录时暴露为「上次的选择」。
  /// 详情读取失败回到 idle 并显示服务器文案，可重试。
  private func recoverEndedFollowup(itemID: String, client: V2Client, generation requestGeneration: Int) async {
    do {
      let detail = try await client.reflectionDetail(itemId: itemID)
      guard requestGeneration == generation else { return }
      reflectionPreviousRecord = detail.reflection
      reflectionPhase = .confirming(summary: detail.suggestion?.summary,
        suggestedCause: detail.suggestion?.suggestedCause,
        suggestedAttemptState: detail.suggestion?.suggestedAttemptState)
    } catch {
      guard requestGeneration == generation else { return }
      reflectionPhase = .idle
      lastError = Self.errorText(error)
    }
  }
}

// MARK: - 卡片重建辅助（卡片字段均为 let，状态更新需重建）

private extension V2WeekView {
  func with(items: [V2ItemCard], backlog: [V2ItemCard]? = nil) -> V2WeekView {
    V2WeekView(week: week, photos: photos, items: items, backlog: backlog ?? self.backlog)
  }
}

private extension V2ItemCard {
  func with(status: V2ItemStatus) -> V2ItemCard {
    V2ItemCard(id: id, shortId: shortId, subject: subject, knowledgeTags: knowledgeTags,
      questionExcerpt: questionExcerpt, badge: badge, status: status, cropUrl: cropUrl, jobId: jobId)
  }
}
