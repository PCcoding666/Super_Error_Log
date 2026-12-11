import XCTest
import Foundation
@testable import StudentCore

// T6b RED: LoopStore——学生一周闭环的界面状态。URLProtocol 合成传输，不连真实服务。
@MainActor final class LoopStoreTests: XCTestCase {
  static let itemID = "itm_0a1b2c3d4e5f6071"
  static let itemID2 = "itm_1111111111111111"
  static let proposalID = "crp_a1b2c3d4e5f60718"
  static let jobID = "3f7b69dc-9d37-4aaa-b965-bb61243445a0"
  static let jpeg = Data([0xff, 0xd8, 0xff, 0xd9])

  override func setUp() { LoopSyntheticProtocol.reset() }

  private func makeStore(client: Bool = true, directory: URL? = nil) throws -> LoopStore {
    let directory = directory ?? FileManager.default.temporaryDirectory
      .appendingPathComponent("LoopStore-" + UUID().uuidString)
    guard client else { return LoopStore(client: nil, cacheDirectory: directory) }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [LoopSyntheticProtocol.self]
    let pairing = try PairingConfiguration(baseURL: "http://127.0.0.1:3196", token: "loop-synthetic-token")
    return LoopStore(client: V2Client(configuration: pairing, sessionConfiguration: configuration),
      cacheDirectory: directory)
  }

  private func waitUntil(_ predicate: @MainActor () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
    for _ in 0..<200 {
      if predicate() { return }
      try? await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("未等到预期状态", file: file, line: line)
  }

  // MARK: - 周视图

  func testRefreshWeekSuccessStoresWeekAndPersistsCache() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("LoopStore-" + UUID().uuidString)
    let store = try makeStore(directory: directory)
    await store.refreshWeek()
    XCTAssertEqual(store.week?.week, "2026-W40")
    XCTAssertNil(store.weekIssue)
    XCTAssertFalse(store.isShowingCache)
    XCTAssertTrue(FileManager.default.fileExists(atPath: directory.appendingPathComponent("loop-cache.json").path), "刷新成功后落盘缓存")
  }

  func testRefreshWeekServerFailureKeepsOldDataAndClassifiesIssue() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    let store = try makeStore()
    await store.refreshWeek()
    LoopSyntheticProtocol.enqueueFailure("GET", "/v2/week", status: 503, message: "服务暂不可用")
    await store.refreshWeek()
    XCTAssertEqual(store.week?.week, "2026-W40", "失败保留旧数据")
    XCTAssertEqual(store.weekIssue, .serviceUnavailable)
  }

  func testRefreshWeekUnauthorizedClassified() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", status: 401, body: #"{"error":{"code":"unauthorized","message":"本地配对令牌无效。"}}"#)
    let store = try makeStore()
    await store.refreshWeek()
    XCTAssertEqual(store.weekIssue, .unauthorized)
    XCTAssertNil(store.week)
  }

  func testRefreshWeekOfflineClassified() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    let store = try makeStore()
    await store.refreshWeek()
    LoopSyntheticProtocol.enqueueTransportFailure("GET", "/v2/week", code: .notConnectedToInternet)
    await store.refreshWeek()
    XCTAssertEqual(store.weekIssue, .offline)
    XCTAssertEqual(store.week?.week, "2026-W40")
  }

  func testRefreshWeekWithoutClientKeepsCacheSilently() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("LoopStore-" + UUID().uuidString)
    let online = try makeStore(directory: directory)
    await online.refreshWeek()
    let offline = try makeStore(client: false, directory: directory)
    XCTAssertTrue(offline.isShowingCache)
    await offline.refreshWeek()
    XCTAssertEqual(offline.week?.week, "2026-W40", "未配对时不发请求、保留缓存显示")
    XCTAssertTrue(offline.isShowingCache)
  }

  // MARK: - 不是错题 / 恢复

  func testDiscardSuccessRemovesItemInPlace() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/discard",
      body: #"{"id":"itm_0a1b2c3d4e5f6071","status":"archived_not_worth_review"}"#)
    let store = try makeStore()
    await store.refreshWeek()
    await store.discard(itemID: Self.itemID)
    XCTAssertTrue(store.week?.items.isEmpty == true, "成功后就地从列表移除，不整页重取")
    XCTAssertEqual(store.discardedItems.map(\.id), [Self.itemID])
    XCTAssertNil(store.lastError)
  }

  func testDiscardConflictKeepsCardAndShowsServerMessage() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/discard", status: 409,
      body: #"{"error":{"code":"conflict","message":"当前状态不能标记为\"不是错题\"。"}}"#)
    let store = try makeStore()
    await store.refreshWeek()
    await store.discard(itemID: Self.itemID)
    XCTAssertEqual(store.week?.items.count, 1, "失败不得改动本地列表")
    XCTAssertEqual(store.lastError, #"当前状态不能标记为"不是错题"。"#)
  }

  func testRestoreAddsCardBackInPlace() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/discard",
      body: #"{"id":"itm_0a1b2c3d4e5f6071","status":"archived_not_worth_review"}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/restore",
      body: #"{"id":"itm_0a1b2c3d4e5f6071","status":"ready_for_reflection"}"#)
    let store = try makeStore()
    await store.refreshWeek()
    await store.discard(itemID: Self.itemID)
    await store.restore(itemID: Self.itemID)
    XCTAssertEqual(store.week?.items.count, 1, "恢复成功后就地加回")
    XCTAssertEqual(store.week?.items[0].status, .readyForReflection)
    XCTAssertTrue(store.discardedItems.isEmpty)
  }

  private func card(_ id: String, _ excerpt: String, status: V2ItemStatus = .readyForReflection) -> V2ItemCard {
    V2ItemCard(id: id, shortId: nil, subject: "数学", knowledgeTags: [], questionExcerpt: excerpt,
      badge: .ok, status: status, cropUrl: "/v2/items/\(id)/crop", jobId: Self.jobID)
  }

  private func serveWeek(items: [V2ItemCard], backlog: [V2ItemCard]) throws {
    let week = V2WeekView(week: "2026-W40", photos: [], items: items, backlog: backlog)
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: try JSONEncoder().encode(week), contentType: "application/json")
  }

  func testBacklogDiscardAndRestoreKeepOrderAndUpdateOfflineCache() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let current = card(Self.itemID2, "本周题")
    let previous = card("itm_0000000000000001", "前一道")
    let removed = card(Self.itemID, "更早的错题", status: .temporarilyMastered)
    let following = card("itm_0000000000000003", "后一道")
    try serveWeek(items: [current], backlog: [previous, removed, following])
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(removed.id)/discard",
      body: #"{"id":"\#(removed.id)","status":"archived_not_worth_review"}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(removed.id)/restore",
      body: #"{"id":"\#(removed.id)","status":"eligible_for_review"}"#)

    let online = try makeStore(directory: directory)
    await online.refreshWeek()
    await online.discard(itemID: removed.id)
    XCTAssertNil(online.lastError)
    XCTAssertEqual(online.week?.items, [current])
    XCTAssertEqual(online.week?.backlog, [previous, following])
    XCTAssertEqual(online.discardedItems.map(\.id), [removed.id])
    let afterDiscard = try makeStore(client: false, directory: directory)
    XCTAssertTrue(afterDiscard.isShowingCache)
    XCTAssertEqual(afterDiscard.week, online.week)

    await online.restore(itemID: removed.id)
    XCTAssertNil(online.lastError)
    XCTAssertEqual(online.week?.items, [current])
    let restored = card(removed.id, "更早的错题", status: .eligibleForReview)
    XCTAssertEqual(online.week?.backlog, [previous, restored, following])
    XCTAssertTrue(online.discardedItems.isEmpty)
    let afterRestore = try makeStore(client: false, directory: directory)
    XCTAssertTrue(afterRestore.isShowingCache)
    XCTAssertEqual(afterRestore.week, online.week)
  }

  func testRestoreAfterRefreshKeepsOneCurrentCardWithServerStatus() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let older = card(Self.itemID, "旧题干", status: .packetGenerated)
    let other = card(Self.itemID2, "另一道")
    try serveWeek(items: [], backlog: [older, other])
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(older.id)/discard",
      body: #"{"id":"\#(older.id)","status":"archived_not_worth_review"}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(older.id)/restore",
      body: #"{"id":"\#(older.id)","status":"eligible_for_review"}"#)
    let store = try makeStore(directory: directory)
    await store.refreshWeek()
    await store.discard(itemID: older.id)

    let fresh = card(older.id, "刷新取得的题干")
    try serveWeek(items: [], backlog: [other, fresh])
    await store.refreshWeek()
    await store.restore(itemID: older.id)
    XCTAssertNil(store.lastError)
    XCTAssertEqual(store.week?.items, [])
    XCTAssertEqual(store.week?.backlog, [other, card(older.id, "刷新取得的题干", status: .eligibleForReview)])
    XCTAssertTrue(store.discardedItems.isEmpty)
    let offline = try makeStore(client: false, directory: directory)
    XCTAssertEqual(offline.week, store.week)
  }

  // MARK: - 复盘状态机

  private func primeAsk(question: String = "你原来写 x=1，这一步当时是怎么想的？") {
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection/ask",
      body: #"{"turn":1,"question":"\#(question)","source":"ai"}"#)
  }

  func testReflectionSingleTurnFlow() async throws {
    primeAsk()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection/answer",
      body: #"{"turn":1,"summary":"把移项当成了照抄，漏了变号","suggestedCause":"推理步骤","suggestedAttemptState":"方法基本正确但步骤出错","secondQuestion":null}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection",
      body: #"{"id":"dia_9f8e7d6c5b4a3210","attemptState":"方法基本正确但步骤出错","cause":"推理步骤","masteryFeeling":3,"summary":"把移项当成了照抄，漏了变号","adoptedAi":true,"source":"v2","createdAt":"2026-09-30T08:25:00.000Z","status":"eligible_for_review"}"#)
    let store = try makeStore()
    XCTAssertEqual(store.reflectionPhase, .idle)
    await store.startReflection(itemID: Self.itemID)
    XCTAssertEqual(store.reflectionPhase, .waitingAnswer(question: "你原来写 x=1，这一步当时是怎么想的？", turn: 1))
    await store.answerFollowup("我以为移项不用变号，直接就抄过来了")
    XCTAssertEqual(store.reflectionPhase,
      .confirming(summary: "把移项当成了照抄，漏了变号", suggestedCause: "推理步骤", suggestedAttemptState: "方法基本正确但步骤出错"))
    await store.submitReflection(attemptState: "方法基本正确但步骤出错", cause: "推理步骤", masteryFeeling: 3, summary: nil)
    XCTAssertEqual(store.reflectionPhase, .done)
    XCTAssertNil(store.lastError)
  }

  func testReflectionTwoTurnFlow() async throws {
    primeAsk()
    LoopSyntheticProtocol.enqueue("POST", "/v2/items/\(Self.itemID)/reflection/answer",
      body: #"{"turn":1,"summary":"把移项当成了照抄，漏了变号","suggestedCause":"推理步骤","suggestedAttemptState":"方法基本正确但步骤出错","secondQuestion":"等号另一边你是怎么处理的？"}"#)
    LoopSyntheticProtocol.enqueue("POST", "/v2/items/\(Self.itemID)/reflection/answer",
      body: #"{"turn":2,"summary":"两边都照抄了，没有变号","suggestedCause":"推理步骤","suggestedAttemptState":"方法基本正确但步骤出错","secondQuestion":null}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection",
      body: #"{"id":"dia_9f8e7d6c5b4a3210","attemptState":"方法基本正确但步骤出错","cause":"推理步骤","masteryFeeling":3,"summary":"两边都照抄了，没有变号","adoptedAi":true,"source":"v2","createdAt":"2026-09-30T08:25:00.000Z","status":"eligible_for_review"}"#)
    let store = try makeStore()
    await store.startReflection(itemID: Self.itemID)
    await store.answerFollowup("我以为移项不用变号")
    XCTAssertEqual(store.reflectionPhase, .waitingAnswer(question: "等号另一边你是怎么处理的？", turn: 2), "有第二轮问题时回到 waitingAnswer")
    await store.answerFollowup("另一边也直接抄了")
    XCTAssertEqual(store.reflectionPhase,
      .confirming(summary: "两边都照抄了，没有变号", suggestedCause: "推理步骤", suggestedAttemptState: "方法基本正确但步骤出错"))
    await store.submitReflection(attemptState: "方法基本正确但步骤出错", cause: "推理步骤", masteryFeeling: 2, summary: nil)
    XCTAssertEqual(store.reflectionPhase, .done)
  }

  func testReflectionSummarizeFailureFallsBackToManualChoices() async throws {
    primeAsk()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection/answer",
      body: #"{"turn":1,"summary":null,"suggestedCause":null,"suggestedAttemptState":null,"secondQuestion":null}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection",
      body: #"{"id":"dia_9f8e7d6c5b4a3210","attemptState":"完全不会","cause":"知识概念","masteryFeeling":0,"summary":null,"adoptedAi":false,"source":"v2","createdAt":"2026-09-30T08:25:00.000Z","status":"eligible_for_review"}"#)
    let store = try makeStore()
    await store.startReflection(itemID: Self.itemID)
    await store.answerFollowup("我不知道")
    XCTAssertEqual(store.reflectionPhase, .confirming(summary: nil, suggestedCause: nil, suggestedAttemptState: nil),
      "归纳失败进入手选")
    await store.submitReflection(attemptState: "完全不会", cause: "知识概念", masteryFeeling: 0, summary: nil)
    XCTAssertEqual(store.reflectionPhase, .done)
  }

  func testReflectionAskFailureReturnsToIdle() async throws {
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection/ask", status: 502,
      body: #"{"error":{"code":"bad_gateway","message":"追问服务暂时不可用，请稍后再试。"}}"#)
    let store = try makeStore()
    await store.startReflection(itemID: Self.itemID)
    XCTAssertEqual(store.reflectionPhase, .idle, "失败回到上一个稳定状态")
    XCTAssertEqual(store.lastError, "追问服务暂时不可用，请稍后再试。")
  }

  func testReflectionAnswerFailureReturnsToWaitingAnswer() async throws {
    primeAsk()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection/answer", status: 502,
      body: #"{"error":{"code":"bad_gateway","message":"这次没归纳出来，请再说一次。"}}"#)
    let store = try makeStore()
    await store.startReflection(itemID: Self.itemID)
    await store.answerFollowup("我以为移项不用变号")
    XCTAssertEqual(store.reflectionPhase, .waitingAnswer(question: "你原来写 x=1，这一步当时是怎么想的？", turn: 1))
    XCTAssertEqual(store.lastError, "这次没归纳出来，请再说一次。")
  }

  func testReflectionSubmitFailureReturnsToConfirming() async throws {
    primeAsk()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection/answer",
      body: #"{"turn":1,"summary":"把移项当成了照抄，漏了变号","suggestedCause":"推理步骤","suggestedAttemptState":"方法基本正确但步骤出错","secondQuestion":null}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection", status: 500,
      body: #"{"error":{"code":"invalid_request","message":"服务暂时无法保存，请稍后再试。"}}"#)
    let store = try makeStore()
    await store.startReflection(itemID: Self.itemID)
    await store.answerFollowup("我以为移项不用变号")
    await store.submitReflection(attemptState: "方法基本正确但步骤出错", cause: "推理步骤", masteryFeeling: 3, summary: nil)
    XCTAssertEqual(store.reflectionPhase,
      .confirming(summary: "把移项当成了照抄，漏了变号", suggestedCause: "推理步骤", suggestedAttemptState: "方法基本正确但步骤出错"),
      "提交失败回到 confirming，学生已选内容不丢")
    XCTAssertEqual(store.lastError, "服务暂时无法保存，请稍后再试。")
  }

  func testReflectionSubmitUpdatesWeekCardStatus() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    primeAsk()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection/answer",
      body: #"{"turn":1,"summary":"把移项当成了照抄，漏了变号","suggestedCause":"推理步骤","suggestedAttemptState":"方法基本正确但步骤出错","secondQuestion":null}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/reflection",
      body: #"{"id":"dia_9f8e7d6c5b4a3210","attemptState":"方法基本正确但步骤出错","cause":"推理步骤","masteryFeeling":3,"summary":"把移项当成了照抄，漏了变号","adoptedAi":true,"source":"v2","createdAt":"2026-09-30T08:25:00.000Z","status":"eligible_for_review"}"#)
    let store = try makeStore()
    await store.refreshWeek()
    await store.startReflection(itemID: Self.itemID)
    await store.answerFollowup("我以为移项不用变号")
    await store.submitReflection(attemptState: "方法基本正确但步骤出错", cause: "推理步骤", masteryFeeling: 3, summary: nil)
    XCTAssertEqual(store.week?.items[0].status, .eligibleForReview)
    XCTAssertEqual(LoopSyntheticProtocol.requests().filter { $0.url?.path.hasPrefix("/v2/practice") == true }.count, 0,
      "复盘提交不再触碰已下线的练习接口")
  }

  // MARK: - 修改识别结果

  private func primeEvidence(revision: Int = 1) {
    LoopSyntheticProtocol.respond("GET", "/v2/items/\(Self.itemID)/evidence",
      body: #"{"questionText":"已知 x+y=1，求 x 的值。","subject":"数学","knowledgeTags":["一元一次方程"],"observations":[{"id":"o1","kind":"student_work","text":"x=1"}],"badge":"ok","revision":\#(revision)}"#)
  }

  func testProposeThenAcceptUpdatesWeekCard() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    primeEvidence()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct",
      body: #"{"proposalId":"crp_a1b2c3d4e5f60718","revision":1,"changes":[{"field":"questionText","before":"已知 x+y=1，求 x 的值。","after":"已知 x+y=1，求 y 的值。","find":"x 的值","replace":"y 的值"}],"clarify":null}"#)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct/accept",
      body: #"{"revision":2,"card":{"id":"itm_0a1b2c3d4e5f6071","shortId":"M-12","subject":"数学","knowledgeTags":["一元一次方程"],"questionExcerpt":"已知 x+y=1，求 y 的值。","badge":"ok","status":"ready_for_reflection","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}}"#)
    let store = try makeStore()
    await store.refreshWeek()
    await store.loadEvidence(itemID: Self.itemID)
    XCTAssertEqual(store.evidence?.revision, 1)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .voice)
    XCTAssertEqual(store.proposal?.proposalId, Self.proposalID)
    let requestIDs = correctionRequestIDs()
    XCTAssertEqual(requestIDs.count, 1)
    XCTAssertNotNil(UUID(uuidString: requestIDs[0]), "每次生成建议生成新的 UUID clientRequestId")
    await store.acceptProposal()
    XCTAssertEqual(store.week?.items[0].questionExcerpt, "已知 x+y=1，求 y 的值。", "接受成功后用返回卡片更新本地列表")
    XCTAssertNil(store.proposal)
    XCTAssertNil(store.lastError)
  }

  // T6c：retryProposal 只用于连接失败（没有收到服务器回应）的原样重试；复用同一 clientRequestId。
  func testRetryProposalReusesClientRequestID() async throws {
    primeEvidence()
    LoopSyntheticProtocol.enqueueTransportFailure("POST", "/v2/items/\(Self.itemID)/correct", code: .notConnectedToInternet)
    LoopSyntheticProtocol.enqueue("POST", "/v2/items/\(Self.itemID)/correct",
      body: #"{"proposalId":"crp_a1b2c3d4e5f60718","revision":1,"changes":[{"field":"questionText","before":"已知 x+y=1，求 x 的值。","after":"已知 x+y=1，求 y 的值。","find":"x 的值","replace":"y 的值"}],"clarify":null}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .voice)
    XCTAssertNil(store.proposal)
    XCTAssertTrue(store.proposalRetryable, "连接失败才可原样重试")
    await store.retryProposal()
    XCTAssertEqual(store.proposal?.proposalId, Self.proposalID)
    let requestIDs = correctionRequestIDs()
    XCTAssertEqual(requestIDs.count, 2)
    XCTAssertEqual(requestIDs[0], requestIDs[1], "连接失败的原样重试复用同一个 clientRequestId")
  }

  // 收到了服务器回应（502）的失败不可原样重试：retryProposal 直接返回，不发请求。
  func testRetryProposalAfterServerFailureDoesNothing() async throws {
    primeEvidence()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct", status: 502,
      body: #"{"error":{"code":"bad_gateway","message":"这次没生成出可用的修改，请换个说法或用键盘直接改"}}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .voice)
    XCTAssertNil(store.proposal)
    XCTAssertFalse(store.proposalRetryable)
    await store.retryProposal()
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "POST", path: "/v2/items/\(Self.itemID)/correct").count, 1,
      "收到服务器回应的失败不得原样重试（重试要换新请求标识）")
  }

  func testProposeConflictRefreshesEvidenceWithNotice() async throws {
    primeEvidence(revision: 3)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct", status: 409,
      body: #"{"error":{"code":"conflict","message":"识别结果已更新，请重新加载。"},"revision":4}"#)
    primeEvidence(revision: 4)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .keyboard)
    XCTAssertEqual(store.proposalNotice, "内容已更新，请再看一眼。")
    XCTAssertNil(store.proposal)
    XCTAssertEqual(store.evidence?.revision, 4, "409 时用新 revision 重新取识别结果")
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "GET", path: "/v2/items/\(Self.itemID)/evidence").count, 2)
  }

  func testApplyDirectSuccessUpdatesCard() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    primeEvidence()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct/direct",
      body: #"{"revision":2,"card":{"id":"itm_0a1b2c3d4e5f6071","shortId":"M-12","subject":"物理","knowledgeTags":["一元一次方程"],"questionExcerpt":"已知 x+y=1，求 x 的值。","badge":"ok","status":"ready_for_reflection","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}}"#)
    let store = try makeStore()
    await store.refreshWeek()
    await store.loadEvidence(itemID: Self.itemID)
    let change = V2CorrectionChange(field: .subject, observationId: nil, before: "数学", after: "物理", find: nil, replace: nil)
    await store.applyDirect(changes: [change])
    XCTAssertEqual(store.week?.items[0].subject, "物理")
    XCTAssertNotNil(store.evidence, "T6c-R1：成功后保留并重取识别结果（详情页不停在转圈）")
    XCTAssertNil(store.lastError)
  }

  // MARK: - 离线缓存

  func testCacheRoundTripShowsCacheOnLaunch() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("LoopStore-" + UUID().uuidString)
    let online = try makeStore(directory: directory)
    await online.refreshWeek()
    let relaunched = try makeStore(directory: directory)
    XCTAssertTrue(relaunched.isShowingCache)
    XCTAssertNotNil(relaunched.cacheSavedAt)
    XCTAssertEqual(relaunched.week, online.week)
    await relaunched.refreshWeek()
    XCTAssertFalse(relaunched.isShowingCache, "联网刷新成功后不再是缓存显示")
    XCTAssertEqual(LoopSyntheticProtocol.requests().filter {
      $0.url?.path.hasPrefix("/v2/practice") == true || $0.url?.path == "/v2/settings"
    }.count, 0, "启动与刷新不再请求已下线的练习 / 设置接口")
  }

  /// 旧版本留下的缓存带练习 / 设置 / 回报键：不迁移、不删数据，周视图照常读出。
  func testOldCacheWithRetiredPracticeKeysStillLoadsWeek() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("LoopStore-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let oldCache = """
    {"week":\(V2ModelTests.weekJSON),"currentPractice":{"id":"pkt_1a2b3c4d5e6f7081"},
     "settings":{"practiceSlot":"本周内","paperLocation":"varies"},
     "summary":{"answered":3},"summaryPracticeID":"pkt_1a2b3c4d5e6f7081",
     "savedAt":"2026-09-30T08:20:00.000Z"}
    """
    try Data(oldCache.utf8).write(to: directory.appendingPathComponent("loop-cache.json"))
    let store = try makeStore(client: false, directory: directory)
    XCTAssertEqual(store.week?.week, "2026-W40", "旧缓存里的周视图原样保留")
    XCTAssertTrue(store.isShowingCache)
    XCTAssertNotNil(store.cacheSavedAt)
  }

  func testCorruptCacheIsDeletedAndIgnored() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("LoopStore-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let cacheURL = directory.appendingPathComponent("loop-cache.json")
    try Data("not-json-at-all".utf8).write(to: cacheURL)
    let store = try makeStore(directory: directory)
    XCTAssertNil(store.week)
    XCTAssertFalse(store.isShowingCache)
    XCTAssertNil(store.cacheSavedAt)
    XCTAssertFalse(FileManager.default.fileExists(atPath: cacheURL.path), "损坏缓存删除，不阻塞启动")
  }

  // MARK: - 图片缓存

  func testCropFileURLDeduplicatesConcurrentDownloads() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/items/\(Self.itemID)/crop", body: Self.jpeg, contentType: "image/jpeg")
    let store = try makeStore()
    async let first = store.cropFileURL(itemID: Self.itemID)
    async let second = store.cropFileURL(itemID: Self.itemID)
    let (firstURL, secondURL) = await (first, second)
    XCTAssertNotNil(firstURL)
    XCTAssertEqual(firstURL, secondURL)
    XCTAssertEqual(try Data(contentsOf: XCTUnwrap(firstURL)), Self.jpeg)
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "GET", path: "/v2/items/\(Self.itemID)/crop").count, 1,
      "并发请求同一张图只下载一次")
    _ = await store.cropFileURL(itemID: Self.itemID)
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "GET", path: "/v2/items/\(Self.itemID)/crop").count, 1,
      "已缓存直接返回，不再请求")
  }

  // T6g RED：整题大图与题干小图分开缓存（<id>-full.jpg / <id>.jpg），分别请求一次。
  func testCropFileURLFullScopeCachesSeparatelyFromQuestion() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/items/\(Self.itemID)/crop", body: Self.jpeg, contentType: "image/jpeg")
    let store = try makeStore()
    let fullURL = await store.cropFileURL(itemID: Self.itemID, scope: .full)
    let questionURL = await store.cropFileURL(itemID: Self.itemID)
    XCTAssertEqual(fullURL?.lastPathComponent, "\(Self.itemID)-full.jpg")
    XCTAssertEqual(questionURL?.lastPathComponent, "\(Self.itemID).jpg")
    let requests = LoopSyntheticProtocol.requests(method: "GET", path: "/v2/items/\(Self.itemID)/crop")
    XCTAssertEqual(requests.count, 2, "两种图各下载一次")
    XCTAssertEqual(requests.filter { $0.url?.query == "scope=full" }.count, 1, "整题大图带 scope=full")
    XCTAssertEqual(requests.filter { $0.url?.query == nil }.count, 1, "题干小图不带查询参数")
    _ = await store.cropFileURL(itemID: Self.itemID, scope: .full)
    _ = await store.cropFileURL(itemID: Self.itemID)
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "GET", path: "/v2/items/\(Self.itemID)/crop").count, 2,
      "两种缓存各自命中，不再请求")
  }

  // T6g RED：并发去重按「题目 + 种类」——同种类只下载一次，不同种类互不阻塞。
  func testCropFileURLDeduplicatesConcurrentDownloadsPerScope() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/items/\(Self.itemID)/crop", body: Self.jpeg, contentType: "image/jpeg")
    let store = try makeStore()
    async let first = store.cropFileURL(itemID: Self.itemID, scope: .full)
    async let second = store.cropFileURL(itemID: Self.itemID, scope: .full)
    let (firstURL, secondURL) = await (first, second)
    XCTAssertNotNil(firstURL)
    XCTAssertEqual(firstURL, secondURL)
    XCTAssertEqual(
      LoopSyntheticProtocol.requests(method: "GET", path: "/v2/items/\(Self.itemID)/crop")
        .filter { $0.url?.query == "scope=full" }.count, 1,
      "并发请求同一张整题大图只下载一次")
  }

  // MARK: - 忙碌标记

  func testBusyReflectionIgnoresSecondCall() async throws {
    LoopSyntheticProtocol.enqueueHold("POST", "/v2/items/\(Self.itemID)/reflection/ask",
      thenBody: #"{"turn":1,"question":"你原来写 x=1，这一步当时是怎么想的？","source":"ai"}"#)
    let store = try makeStore()
    let first = Task { await store.startReflection(itemID: Self.itemID) }
    await waitUntil { LoopSyntheticProtocol.pendingCount > 0 }
    XCTAssertTrue(store.isBusyReflection)
    await store.startReflection(itemID: Self.itemID)
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "POST", path: "/v2/items/\(Self.itemID)/reflection/ask").count, 1,
      "进行中重复调用不发第二个请求")
    LoopSyntheticProtocol.releaseHeld()
    await first.value
    XCTAssertEqual(store.reflectionPhase, .waitingAnswer(question: "你原来写 x=1，这一步当时是怎么想的？", turn: 1))
    XCTAssertFalse(store.isBusyReflection)
  }

  // MARK: - 夹具

  /// 已发出的"生成修改建议"请求里的 clientRequestId 列表（按发出顺序）。
  private func correctionRequestIDs() -> [String] {
    LoopSyntheticProtocol.requests(method: "POST", path: "/v2/items/\(Self.itemID)/correct").compactMap { request in
      guard let body = request.httpBody,
        let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return nil }
      return object["clientRequestId"] as? String
    }
  }

}

/// T6b 合成传输：永久路由（respond）+ 队列路由（enqueue，按序弹出）+ 传输错误 + hold/release。
/// 队列为空回落到永久路由，再落空回 404 信封。记录全部请求（含正文）。
final class LoopSyntheticProtocol: URLProtocol, @unchecked Sendable {
  private struct Response {
    let status: Int
    let body: Data
    let contentType: String
  }
  private enum Step {
    case respond(Response)
    case transportFailure(URLError.Code)
    case hold(Response)
  }
  private static let lock = NSLock()
  nonisolated(unsafe) private static var recorded: [URLRequest] = []
  nonisolated(unsafe) private static var permanent: [String: Step] = [:]
  nonisolated(unsafe) private static var queues: [String: [Step]] = [:]
  nonisolated(unsafe) private static var held: [(LoopSyntheticProtocol, Response)] = []

  static var pendingCount: Int { lock.withLock { held.count } }
  static func requests() -> [URLRequest] { lock.withLock { recorded } }
  static func requests(method: String, path: String) -> [URLRequest] {
    lock.withLock { recorded.filter { ($0.httpMethod ?? "GET") == method && $0.url?.path == path } }
  }
  static func reset() {
    lock.withLock { recorded = []; permanent = [:]; queues = [:]; held = [] }
  }
  static func respond(_ method: String, _ path: String, status: Int = 200, body: String, contentType: String = "application/json") {
    respond(method, path, status: status, body: Data(body.utf8), contentType: contentType)
  }
  static func respond(_ method: String, _ path: String, status: Int = 200, body: Data, contentType: String) {
    lock.withLock { permanent[key(method, path)] = .respond(Response(status: status, body: body, contentType: contentType)) }
  }
  static func enqueue(_ method: String, _ path: String, status: Int = 200, body: String, contentType: String = "application/json") {
    lock.withLock {
      queues[key(method, path), default: []].append(.respond(Response(status: status, body: Data(body.utf8), contentType: contentType)))
    }
  }
  /// 以错误信封响应（默认 404 之外的失败分类测试用）。
  static func enqueueFailure(_ method: String, _ path: String, status: Int, message: String) {
    enqueue(method, path, status: status, body: #"{"error":{"code":"invalid_request","message":"\#(message)"}}"#)
  }
  static func enqueueTransportFailure(_ method: String, _ path: String, code: URLError.Code) {
    lock.withLock { queues[key(method, path), default: []].append(.transportFailure(code)) }
  }
  static func enqueueHold(_ method: String, _ path: String, thenStatus: Int = 200, thenBody: String, thenContentType: String = "application/json") {
    lock.withLock {
      queues[key(method, path), default: []].append(.hold(Response(status: thenStatus, body: Data(thenBody.utf8), contentType: thenContentType)))
    }
  }
  static func releaseHeld() {
    let batch = lock.withLock { let value = held; held = []; return value }
    for (instance, response) in batch { instance.deliver(response) }
  }
  private static func key(_ method: String, _ path: String) -> String { method + " " + path }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    var captured = request
    if let stream = request.httpBodyStream {
      stream.open()
      var bytes = Data()
      var buffer = [UInt8](repeating: 0, count: 4096)
      while stream.hasBytesAvailable {
        let count = stream.read(&buffer, maxLength: buffer.count)
        if count <= 0 { break }
        bytes.append(buffer, count: count)
      }
      stream.close()
      captured.httpBody = bytes
    }
    let step = Self.lock.withLock { () -> Step in
      Self.recorded.append(captured)
      let key = Self.key(request.httpMethod ?? "GET", request.url?.path ?? "")
      if var queue = Self.queues[key], !queue.isEmpty {
        let step = queue.removeFirst()
        Self.queues[key] = queue
        return step
      }
      if let step = Self.permanent[key] { return step }
      return .respond(Response(status: 404,
        body: Data(#"{"error":{"code":"not_found","message":"接口不存在。"}}"#.utf8),
        contentType: "application/json"))
    }
    switch step {
    case .respond(let response): deliver(response)
    case .transportFailure(let code): client?.urlProtocol(self, didFailWithError: URLError(code))
    case .hold(let response): Self.lock.withLock { Self.held.append((self, response)) }
    }
  }

  private func deliver(_ response: Response) {
    let http = HTTPURLResponse(url: request.url!, statusCode: response.status, httpVersion: nil,
      headerFields: ["Content-Type": response.contentType])!
    client?.urlProtocol(self, didReceive: http, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: response.body)
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}
