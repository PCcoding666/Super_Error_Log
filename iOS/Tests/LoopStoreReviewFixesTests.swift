import XCTest
import Foundation
@testable import StudentCore

// 审查小修——updateClient / clearError / 接受与直改防连点 /
// cropFileURL 失败不写 lastError / 修改重试标记。打印随练习整体下线，相关用例随之移除。
@MainActor final class LoopStoreReviewFixesTests: XCTestCase {
  static let itemID = "itm_0a1b2c3d4e5f6071"
  static let proposalID = "crp_a1b2c3d4e5f60718"

  override func setUp() { LoopSyntheticProtocol.reset() }

  private func makeStore(client: Bool = true, directory: URL? = nil) throws -> LoopStore {
    let directory = directory ?? FileManager.default.temporaryDirectory
      .appendingPathComponent("LoopStoreFix-" + UUID().uuidString)
    guard client else { return LoopStore(client: nil, cacheDirectory: directory) }
    return LoopStore(client: try Self.makeClient(), cacheDirectory: directory)
  }

  private static func makeClient() throws -> V2Client {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [LoopSyntheticProtocol.self]
    let pairing = try PairingConfiguration(baseURL: "http://127.0.0.1:3197", token: "loop-fix-synthetic-token")
    return V2Client(configuration: pairing, sessionConfiguration: configuration)
  }

  private func waitUntil(_ predicate: @MainActor () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
    for _ in 0..<200 {
      if predicate() { return }
      try? await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("未等到预期状态", file: file, line: line)
  }

  private func primeEvidence(revision: Int = 1) {
    LoopSyntheticProtocol.respond("GET", "/v2/items/\(Self.itemID)/evidence",
      body: #"{"questionText":"已知 x+y=1，求 x 的值。","subject":"数学","knowledgeTags":["一元一次方程"],"observations":[{"id":"o1","kind":"student_work","text":"x=1"}],"badge":"ok","revision":\#(revision)}"#)
  }

  private func primeProposal() {
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct",
      body: #"{"proposalId":"crp_a1b2c3d4e5f60718","revision":1,"changes":[{"field":"questionText","before":"已知 x+y=1，求 x 的值。","after":"已知 x+y=1，求 y 的值。","find":"x 的值","replace":"y 的值"}],"clarify":null}"#)
  }

  // MARK: - 1. updateClient

  // 换成 nil：已显示的数据保留并标为缓存；之后刷新不发请求。
  func testUpdateClientToNilKeepsDataMarksCacheAndStopsRequests() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    let store = try makeStore()
    await store.refreshWeek()
    XCTAssertEqual(store.week?.week, "2026-W40")
    XCTAssertFalse(store.isShowingCache)
    store.updateClient(nil)
    XCTAssertEqual(store.week?.week, "2026-W40", "已显示的数据保留")
    XCTAssertTrue(store.isShowingCache, "标为缓存直到下一次刷新成功")
    await store.refreshWeek()
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "GET", path: "/v2/week").count, 1,
      "无客户端不发请求")
  }

  // 换成新客户端：刷新走新客户端，成功后不再是缓存显示。
  func testUpdateClientToNewClientRefreshesThroughIt() async throws {
    let store = try makeStore()
    store.updateClient(try Self.makeClient())
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    await store.refreshWeek()
    XCTAssertEqual(store.week?.week, "2026-W40")
    XCTAssertFalse(store.isShowingCache)
  }

  // 换客户端：清掉复盘 / 修改的进行中状态；迟到的旧响应不得复活修改建议。
  func testUpdateClientClearsInProgressAndDropsLateProposal() async throws {
    primeEvidence()
    LoopSyntheticProtocol.enqueueHold("POST", "/v2/items/\(Self.itemID)/correct",
      thenBody: #"{"proposalId":"crp_a1b2c3d4e5f60718","revision":1,"changes":[{"field":"questionText","before":"已知 x+y=1，求 x 的值。","after":"已知 x+y=1，求 y 的值。","find":"x 的值","replace":"y 的值"}],"clarify":null}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    let first = Task { await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .keyboard) }
    await waitUntil { LoopSyntheticProtocol.pendingCount > 0 }
    XCTAssertTrue(store.isBusyProposal)
    store.updateClient(nil)
    XCTAssertNil(store.evidence, "修改的进行中状态清除")
    XCTAssertNil(store.proposal)
    XCTAssertFalse(store.isBusyProposal)
    XCTAssertEqual(store.reflectionPhase, .idle)
    LoopSyntheticProtocol.releaseHeld()
    await first.value
    try await Task.sleep(for: .milliseconds(20))
    XCTAssertNil(store.proposal, "迟到的旧响应不得复活修改建议")
  }

  // 换客户端后，迟到旧响应不得复活复盘状态机。
  func testUpdateClientPreventsLateReflectionWriteback() async throws {
    LoopSyntheticProtocol.enqueueHold("POST", "/v2/items/\(Self.itemID)/reflection/ask",
      thenBody: #"{"turn":1,"question":"你当时是怎么想的？","source":"ai"}"#)
    let store = try makeStore()
    let first = Task { await store.startReflection(itemID: Self.itemID) }
    await waitUntil { LoopSyntheticProtocol.pendingCount > 0 }
    XCTAssertTrue(store.isBusyReflection)
    store.updateClient(nil)
    XCTAssertEqual(store.reflectionPhase, .idle)
    XCTAssertFalse(store.isBusyReflection)
    LoopSyntheticProtocol.releaseHeld()
    await first.value
    try await Task.sleep(for: .milliseconds(20))
    XCTAssertEqual(store.reflectionPhase, .idle, "旧客户端的迟到响应不得复活复盘状态")
  }

  // MARK: - 2. clearError

  func testClearErrorClearsLastError() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/week", body: V2ModelTests.weekJSON)
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/discard", status: 409,
      body: #"{"error":{"code":"conflict","message":"当前状态不能标记为“不是错题”。"}}"#)
    let store = try makeStore()
    await store.refreshWeek()
    await store.discard(itemID: Self.itemID)
    XCTAssertNotNil(store.lastError)
    store.clearError()
    XCTAssertNil(store.lastError)
  }

  // MARK: - 3. 接受 / 直改防连点

  func testBusyAcceptIgnoresSecondCall() async throws {
    primeEvidence()
    primeProposal()
    LoopSyntheticProtocol.enqueueHold("POST", "/v2/items/\(Self.itemID)/correct/accept",
      thenBody: #"{"revision":2,"card":{"id":"itm_0a1b2c3d4e5f6071","shortId":"M-12","subject":"数学","knowledgeTags":["一元一次方程"],"questionExcerpt":"已知 x+y=1，求 y 的值。","badge":"ok","status":"ready_for_reflection","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .keyboard)
    let first = Task { await store.acceptProposal() }
    await waitUntil { LoopSyntheticProtocol.pendingCount > 0 }
    XCTAssertTrue(store.isBusyApply)
    await store.acceptProposal()
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "POST", path: "/v2/items/\(Self.itemID)/correct/accept").count, 1,
      "进行中重复调用不发第二个请求")
    LoopSyntheticProtocol.releaseHeld()
    await first.value
    XCTAssertFalse(store.isBusyApply)
  }

  func testBusyApplyDirectIgnoresSecondCall() async throws {
    primeEvidence()
    LoopSyntheticProtocol.enqueueHold("POST", "/v2/items/\(Self.itemID)/correct/direct",
      thenBody: #"{"revision":2,"card":{"id":"itm_0a1b2c3d4e5f6071","shortId":"M-12","subject":"物理","knowledgeTags":["一元一次方程"],"questionExcerpt":"已知 x+y=1，求 x 的值。","badge":"ok","status":"ready_for_reflection","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    let change = V2CorrectionChange(field: .subject, observationId: nil, before: "数学", after: "物理", find: nil, replace: nil)
    let first = Task { await store.applyDirect(changes: [change]) }
    await waitUntil { LoopSyntheticProtocol.pendingCount > 0 }
    XCTAssertTrue(store.isBusyApply)
    await store.applyDirect(changes: [change])
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "POST", path: "/v2/items/\(Self.itemID)/correct/direct").count, 1,
      "进行中重复调用不发第二个请求")
    LoopSyntheticProtocol.releaseHeld()
    await first.value
    XCTAssertFalse(store.isBusyApply)
  }

  // MARK: - 5. cropFileURL 失败不写 lastError

  func testCropFailureReturnsNilWithoutTouchingLastError() async throws {
    LoopSyntheticProtocol.respond("GET", "/v2/items/\(Self.itemID)/crop", status: 404,
      body: #"{"error":{"code":"not_found","message":"整题裁图无法读取。"}}"#)
    let store = try makeStore()
    let url = await store.cropFileURL(itemID: Self.itemID)
    XCTAssertNil(url)
    XCTAssertNil(store.lastError, "缩略图取不到不得顶掉真正的错误提示")
  }

  // MARK: - 7. 上次修改失败是否连接失败（没有收到服务器回应）

  func testProposalConnectionFailureMarkedRetryable() async throws {
    primeEvidence()
    LoopSyntheticProtocol.enqueueTransportFailure("POST", "/v2/items/\(Self.itemID)/correct", code: .notConnectedToInternet)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .voice)
    XCTAssertNil(store.proposal)
    XCTAssertTrue(store.proposalRetryable, "连接失败（没有收到服务器回应）可原样重试")
  }

  func testProposalServerFailureNotRetryable() async throws {
    primeEvidence()
    LoopSyntheticProtocol.enqueue("POST", "/v2/items/\(Self.itemID)/correct", status: 502,
      body: #"{"error":{"code":"bad_gateway","message":"这次没生成出可用的修改，请换个说法或用键盘直接改"}}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .voice)
    XCTAssertNil(store.proposal)
    XCTAssertFalse(store.proposalRetryable, "收到了服务器回应（502）：不算连接失败，重试要换新请求标识")
    XCTAssertEqual(store.lastError, "这次没生成出可用的修改，请换个说法或用键盘直接改")
  }

  func testProposalSuccessClearsRetryable() async throws {
    primeEvidence()
    LoopSyntheticProtocol.enqueueTransportFailure("POST", "/v2/items/\(Self.itemID)/correct", code: .notConnectedToInternet)
    primeProposal()
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .voice)
    XCTAssertTrue(store.proposalRetryable)
    await store.retryProposal()
    XCTAssertEqual(store.proposal?.proposalId, Self.proposalID)
    XCTAssertFalse(store.proposalRetryable, "成功后标记清除")
  }

  // MARK: - 8. T6c-R1 换题载入先清空旧结果

  // 从详情页进修改面板同一题已载入：换题时先清空，不短暂显示上一题的内容。
  func testLoadEvidenceForDifferentItemClearsOldEvidenceFirst() async throws {
    primeEvidence()
    let otherID = "itm_2222222222222222"
    LoopSyntheticProtocol.enqueueHold("GET", "/v2/items/\(otherID)/evidence",
      thenBody: #"{"questionText":"另一题题干","subject":"物理","knowledgeTags":[],"observations":[],"badge":"ok","revision":1}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    XCTAssertEqual(store.evidence?.questionText, "已知 x+y=1，求 x 的值。")
    let loading = Task { await store.loadEvidence(itemID: otherID) }
    await waitUntil { LoopSyntheticProtocol.pendingCount > 0 }
    XCTAssertNil(store.evidence, "换题载入期间不得残留上一题的识别结果")
    LoopSyntheticProtocol.releaseHeld()
    await loading.value
    XCTAssertEqual(store.evidence?.questionText, "另一题题干")
  }

  // 同题重载：保留旧结果直到新结果到达（不闪空）。
  func testLoadEvidenceSameItemKeepsOldWhileReloading() async throws {
    primeEvidence()
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    LoopSyntheticProtocol.enqueueHold("GET", "/v2/items/\(Self.itemID)/evidence",
      thenBody: #"{"questionText":"已知 x+y=1，求 x 的值。","subject":"数学","knowledgeTags":["一元一次方程"],"observations":[{"id":"o1","kind":"student_work","text":"x=1"}],"badge":"ok","revision":2}"#)
    let reloading = Task { await store.loadEvidence(itemID: Self.itemID) }
    await waitUntil { LoopSyntheticProtocol.pendingCount > 0 }
    XCTAssertNotNil(store.evidence, "同题重载期间保留旧结果")
    LoopSyntheticProtocol.releaseHeld()
    await reloading.value
    XCTAssertEqual(store.evidence?.revision, 2)
  }

  // MARK: - 9. T6c-R1 修改成功：显式信号 + 保留并重取识别结果

  // 接受成功：correctionAppliedCount +1；识别结果清空改为重取最新（详情页不停在转圈）。
  func testAcceptProposalSignalsAppliedAndRefetchesEvidence() async throws {
    primeEvidence()
    primeProposal()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct/accept",
      body: #"{"revision":2,"card":{"id":"itm_0a1b2c3d4e5f6071","shortId":"M-12","subject":"数学","knowledgeTags":["一元一次方程"],"questionExcerpt":"已知 x+y=1，求 y 的值。","badge":"ok","status":"ready_for_reflection","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .keyboard)
    XCTAssertEqual(store.correctionAppliedCount, 0)
    await store.acceptProposal()
    XCTAssertEqual(store.correctionAppliedCount, 1, "修改已生效的显式信号（界面据此关面板）")
    XCTAssertNil(store.proposal)
    XCTAssertNotNil(store.evidence, "成功后保留识别结果")
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "GET", path: "/v2/items/\(Self.itemID)/evidence").count, 2,
      "成功后重新取一次识别结果（新版本号与内容）")
    XCTAssertNil(store.lastError)
  }

  // 直改成功：同样计数 +1 并重取识别结果。
  func testApplyDirectSignalsAppliedAndRefetchesEvidence() async throws {
    primeEvidence()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct/direct",
      body: #"{"revision":2,"card":{"id":"itm_0a1b2c3d4e5f6071","shortId":"M-12","subject":"物理","knowledgeTags":["一元一次方程"],"questionExcerpt":"已知 x+y=1，求 x 的值。","badge":"ok","status":"ready_for_reflection","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    let change = V2CorrectionChange(field: .subject, observationId: nil, before: "数学", after: "物理", find: nil, replace: nil)
    await store.applyDirect(changes: [change])
    XCTAssertEqual(store.correctionAppliedCount, 1)
    XCTAssertNotNil(store.evidence, "成功后保留识别结果")
    XCTAssertEqual(LoopSyntheticProtocol.requests(method: "GET", path: "/v2/items/\(Self.itemID)/evidence").count, 2)
    XCTAssertNil(store.lastError)
  }

  // MARK: - 10. T6c-R1 AI 只反问、没有给出修改

  // changes 为空、只有 clarify：不出修改建议（不显示「接受修改」），反问交回输入区。
  func testClarifyOnlyProposalStaysInInstructionMode() async throws {
    primeEvidence()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct",
      body: #"{"proposalId":"crp_a1b2c3d4e5f60718","revision":1,"changes":[],"clarify":"你想改的是题干还是你的作答？"}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "不对", method: .keyboard)
    XCTAssertNil(store.proposal, "没有修改时不出「接受修改」")
    XCTAssertEqual(store.clarifyPrompt, "你想改的是题干还是你的作答？")
    XCTAssertFalse(store.proposalRetryable)
    XCTAssertNil(store.lastError)
  }

  // 补充后再生成：清掉反问，正常出建议。
  func testNewProposalAfterClarifyClearsPrompt() async throws {
    primeEvidence()
    LoopSyntheticProtocol.enqueue("POST", "/v2/items/\(Self.itemID)/correct",
      body: #"{"proposalId":"crp_a1b2c3d4e5f60718","revision":1,"changes":[],"clarify":"你想改的是题干还是你的作答？"}"#)
    LoopSyntheticProtocol.enqueue("POST", "/v2/items/\(Self.itemID)/correct",
      body: #"{"proposalId":"crp_b1b2c3d4e5f60718","revision":1,"changes":[{"field":"questionText","before":"已知 x+y=1，求 x 的值。","after":"已知 x+y=1，求 y 的值。","find":"x 的值","replace":"y 的值"}],"clarify":null}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "不对", method: .keyboard)
    XCTAssertEqual(store.clarifyPrompt, "你想改的是题干还是你的作答？")
    await store.proposeCorrection(instruction: "题干，求的是 y 不是 x", method: .keyboard)
    XCTAssertNil(store.clarifyPrompt, "再次生成后反问清除")
    XCTAssertEqual(store.proposal?.proposalId, "crp_b1b2c3d4e5f60718")
  }

  // 有修改也有反问：正常出建议（不属于只反问）。
  func testProposalWithChangesAndClarifyShowsProposal() async throws {
    primeEvidence()
    LoopSyntheticProtocol.respond("POST", "/v2/items/\(Self.itemID)/correct",
      body: #"{"proposalId":"crp_a1b2c3d4e5f60718","revision":1,"changes":[{"field":"questionText","before":"已知 x+y=1，求 x 的值。","after":"已知 x+y=1，求 y 的值。","find":"x 的值","replace":"y 的值"}],"clarify":"顺带确认：是求 y 吗？"}"#)
    let store = try makeStore()
    await store.loadEvidence(itemID: Self.itemID)
    await store.proposeCorrection(instruction: "题目求的是 y 不是 x", method: .keyboard)
    XCTAssertEqual(store.proposal?.proposalId, Self.proposalID)
    XCTAssertNil(store.clarifyPrompt)
  }
}
