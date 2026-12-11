import XCTest
import Foundation
@testable import StudentCore

// T6a RED: /v2 模型（docs/mobile-v2-api.md 第 3、4 节）。合成文档，不连真实服务。
final class V2ModelTests: XCTestCase {
  private struct Box<T: Decodable>: Decodable { let value: T }
  private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try RecognitionCodec.decoder().decode(T.self, from: Data(json.utf8))
  }
  private func boxed<T: Decodable>(_ type: T.Type, _ raw: String) throws -> T {
    try decode(Box<T>.self, #"{"value":\#(raw)}"#).value
  }

  // MARK: - 常量（§4 原文）

  func testAttemptStatesAndCausesMatchSpecOriginalText() {
    XCTAssertEqual(V2ReflectionText.attemptStates,
      ["完全不会", "知道考什么但没想到方法", "方法基本正确但步骤出错", "本来会但审题计算书写失误", "时间不足", "其他"])
    XCTAssertEqual(V2ReflectionText.causes,
      ["知识概念", "方法选择", "推理步骤", "计算", "审题遗漏", "表达规范", "时间注意力状态"])
  }

  // MARK: - 枚举容忍未知取值

  func testItemStatusKeepsUnknownRawValueAndRoundTrips() throws {
    let card = try decode(V2ItemCard.self, #"{"id":"itm_0a1b2c3d4e5f6071","shortId":"M-12","subject":"数学","knowledgeTags":["一元一次方程"],"questionExcerpt":"已知 x+y=1，求 x 的值。","badge":"ok","status":"brand_new_state","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}"#)
    XCTAssertEqual(card.status, .unknown("brand_new_state"))
    XCTAssertEqual(card.status.rawValue, "brand_new_state")
    let reencoded = try JSONEncoder().encode(card)
    let again = try decode(V2ItemCard.self, String(decoding: reencoded, as: UTF8.self))
    XCTAssertEqual(again.status, .unknown("brand_new_state"), "未知状态编码后再解码必须保留原文")
  }

  func testKnownItemStatusAndBadgeDecodeToKnownCases() throws {
    let card = try decode(V2ItemCard.self, #"{"id":"itm_0a1b2c3d4e5f6071","shortId":null,"subject":null,"knowledgeTags":[],"questionExcerpt":null,"badge":"low","status":"ready_for_reflection","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}"#)
    XCTAssertEqual(card.status, .readyForReflection)
    XCTAssertEqual(card.badge, .low)
    XCTAssertNil(card.shortId)
    XCTAssertNil(card.subject)
    XCTAssertNil(card.questionExcerpt)
  }

  func testEveryTolerantEnumKeepsUnknownValue() throws {
    XCTAssertEqual(try boxed(V2ItemStatus.self, #""future_status""#), .unknown("future_status"))
    XCTAssertEqual(try boxed(V2ItemBadge.self, #""sparkly""#), .unknown("sparkly"))
    XCTAssertEqual(try boxed(V2PhotoRecognition.self, #""half_done""#), .unknown("half_done"))
    XCTAssertEqual(try boxed(V2CorrectionMethod.self, #""gesture""#), .unknown("gesture"))
    XCTAssertEqual(try boxed(V2CorrectionField.self, #""chapter""#), .unknown("chapter"))
    XCTAssertEqual(try boxed(V2ReflectionSource.self, #""parent""#), .unknown("parent"))
  }

  func testKnownEnumCasesAcrossTheBoard() throws {
    XCTAssertEqual(try boxed(V2ItemStatus.self, #""temporarily_mastered""#), .temporarilyMastered)
    XCTAssertEqual(try boxed(V2ItemStatus.self, #""archived_not_worth_review""#), .archivedNotWorthReview)
    XCTAssertEqual(try boxed(V2PhotoRecognition.self, #""done""#), .done)
    XCTAssertEqual(try boxed(V2CorrectionMethod.self, #""keyboard""#), .keyboard)
    XCTAssertEqual(try boxed(V2CorrectionField.self, #""observation""#), .observation)
    XCTAssertEqual(try boxed(V2ReflectionSource.self, #""fallback""#), .fallback)
  }

  // MARK: - 日期

  func testISO8601TimestampWithMillisecondsDecodes() throws {
    let registration = try decode(V2PhotoRegistration.self,
      #"{"jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0","registeredAt":"2026-09-30T08:15:00.123Z"}"#)
    XCTAssertEqual(registration.registeredAt.timeIntervalSince1970.truncatingRemainder(dividingBy: 1), 0.123, accuracy: 0.0005)
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    XCTAssertEqual(registration.registeredAt, formatter.date(from: "2026-09-30T08:15:00.123Z"))
  }

  // MARK: - 接口示例形状（§3）

  func testWeekViewDecodesSpecExample() throws {
    let week = try decode(V2WeekView.self, V2ModelTests.weekJSON)
    XCTAssertEqual(week.week, "2026-W40")
    XCTAssertEqual(week.photos.count, 1)
    XCTAssertEqual(week.photos[0].recognition, .done)
    XCTAssertTrue(week.photos[0].bridged)
    XCTAssertNil(week.photos[0].bridgeError)
    XCTAssertEqual(week.photos[0].itemCount, 3)
    XCTAssertEqual(week.items.count, 1)
    XCTAssertEqual(week.items[0].id, "itm_0a1b2c3d4e5f6071")
    XCTAssertEqual(week.items[0].knowledgeTags, ["一元一次方程"])
    XCTAssertTrue(week.backlog.isEmpty)
  }

  func testCorrectionProposalDecodesChangesWithObservationAndUnknownField() throws {
    let proposal = try decode(V2CorrectionProposal.self, #"{"proposalId":"crp_a1b2c3d4e5f60718","revision":1,"changes":[{"field":"questionText","before":"已知 x+y=1，求 x 的值。","after":"已知 x+y=1，求 y 的值。","find":"x 的值","replace":"y 的值"},{"field":"observation","observationId":"o1","before":"x=1","after":"x=2"},{"field":"futureField","before":"a","after":"b"}],"clarify":null}"#)
    XCTAssertEqual(proposal.changes[0].field, .questionText)
    XCTAssertEqual(proposal.changes[0].find, "x 的值")
    XCTAssertEqual(proposal.changes[1].field, .observation)
    XCTAssertEqual(proposal.changes[1].observationId, "o1")
    XCTAssertEqual(proposal.changes[2].field, .unknown("futureField"))
    XCTAssertNil(proposal.clarify)
  }

  func testCorrectionChangeEncodesWithoutAbsentOptionals() throws {
    let change = V2CorrectionChange(field: .subject, observationId: nil, before: "数学", after: "物理", find: nil, replace: nil)
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(change)) as? [String: Any])
    XCTAssertEqual(object["field"] as? String, "subject")
    XCTAssertEqual(object["before"] as? String, "数学")
    XCTAssertNil(object["observationId"])
    XCTAssertNil(object["find"])
  }

  // MARK: - 夹具（接口说明原文示例）

  static let weekJSON = #"{"week":"2026-W40","photos":[{"jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0","registeredAt":"2026-09-30T08:15:00.123Z","recognition":"done","bridged":true,"bridgeError":null,"itemCount":3}],"items":[{"id":"itm_0a1b2c3d4e5f6071","shortId":"M-12","subject":"数学","knowledgeTags":["一元一次方程"],"questionExcerpt":"已知 x+y=1，求 x 的值。","badge":"ok","status":"ready_for_reflection","cropUrl":"/v2/items/itm_0a1b2c3d4e5f6071/crop","jobId":"3f7b69dc-9d37-4aaa-b965-bb61243445a0"}],"backlog":[]}"#

}
