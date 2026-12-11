import XCTest
import Foundation
@testable import StudentCore

// WeekPlan：本周清单（拍卷子 → 勾错题）、先连上、被挡（没联网 / 忙 / 连不上）、本机照片归类。
// 练习已整体下线：选题 / 说说为什么错 / 打印 / 录结果不再是清单步骤。
final class WeekPlanTests: XCTestCase {

  // MARK: - 合成数据

  private static let thisWeek = "2026-W41"

  private func input(connection: WeekPlan.Connection = .ok,
    weekKey: String? = WeekPlanTests.thisWeek, photos: [String] = [], items: Int = 0,
    local: [WeekPlan.LocalPhoto] = [], skipped: Set<WeekPlan.StepKind> = []) -> WeekPlan.Input {
    WeekPlan.Input(connection: connection, weekKey: weekKey, weekPhotoJobIDs: photos, weekItemCount: items,
      localPhotos: local, skipped: skipped)
  }

  private func photo(_ number: Int, _ state: WeekPlan.LocalPhoto.State, job: String? = nil) -> WeekPlan.LocalPhoto {
    WeekPlan.LocalPhoto(number: number, taskID: UUID(), jobID: job, state: state)
  }

  private func kinds(_ result: WeekPlan.Result) -> [WeekPlan.StepKind] { result.steps.map(\.kind) }

  // MARK: - 规则 0：先连上

  func testUnpairedShowsConnectWithScanAndNoSteps() {
    let result = WeekPlan.make(input(connection: .unpaired))
    XCTAssertEqual(result.stage, .connect(.unpaired))
    XCTAssertTrue(result.steps.isEmpty, "没连上时不显示步骤")
    XCTAssertEqual(result.next?.primary?.title, "扫码连接")
    XCTAssertEqual(result.next?.primary?.action, .scan)
  }

  func testUnauthorizedAndIncompatibleAskForANewQRCode() {
    let unauthorized = WeekPlan.make(input(connection: .unauthorized))
    XCTAssertEqual(unauthorized.stage, .connect(.unauthorized))
    XCTAssertEqual(unauthorized.next?.primary?.title, "重新扫码")
    XCTAssertEqual(unauthorized.next?.primary?.action, .rescan)
    let incompatible = WeekPlan.make(input(connection: .incompatible))
    XCTAssertEqual(incompatible.stage, .connect(.incompatible))
    XCTAssertEqual(incompatible.next?.primary?.title, "扫新的二维码", "原「查看帮助」名不副实")
    XCTAssertEqual(incompatible.next?.primary?.action, .rescan)
  }

  func testWithoutWeekViewOnlyShowsLoading() {
    let result = WeekPlan.make(input(weekKey: nil))
    XCTAssertEqual(result.stage, .loading)
    XCTAssertTrue(result.steps.isEmpty)
    XCTAssertNil(result.next)
  }

  // MARK: - 本周清单：拍卷子 → 勾错题

  func testFirstUseHighlightsShootingWithTwoSteps() {
    let result = WeekPlan.make(input())
    XCTAssertEqual(result.stage, .checklist)
    XCTAssertEqual(kinds(result), [.shoot, .pick])
    XCTAssertEqual(result.header, "今天大约 5 分钟，一共 2 步")
    XCTAssertEqual(result.currentIndex, 0, "第一次用：步骤 1 高亮，没有空白页")
    XCTAssertEqual(result.steps[0].detail, "整页拍，一页一张")
    XCTAssertEqual(result.next?.primary?.title, "拍第一页")
    XCTAssertEqual(result.next?.primary?.action, .capture)
    XCTAssertEqual(result.next?.caption, "第 1 步，共 2 步 · 大约 2 分钟")
    XCTAssertEqual(result.next?.secondary.map(\.title), ["这周没发卷子，跳过"])
  }

  func testSkippingShootSaysNoNewPapersAndFinishesTheList() {
    let result = WeekPlan.make(input(skipped: [.shoot]))
    XCTAssertTrue(result.steps[0].isDone)
    XCTAssertEqual(result.steps[0].detail, "这周没拍卷子")
    XCTAssertEqual(result.steps[1].detail, "这周没有新卷子")
    XCTAssertTrue(result.steps[1].isDone)
    XCTAssertNil(result.currentIndex)
    XCTAssertNil(result.next, "没有练习流程可走，清单做完就没有下一步按钮")
  }

  func testPhotosBeingFoundMakeTheButtonWaitWithoutSecondary() {
    let result = WeekPlan.make(input(local: [photo(1, .uploading), photo(2, .finding, job: "job-2")]))
    XCTAssertEqual(result.steps[0].detail, "已拍 2 张")
    XCTAssertEqual(result.steps[1].detail, "AI 正在找题（2 张）")
    XCTAssertEqual(result.steps[1].tone, .blue)
    XCTAssertEqual(result.currentIndex, 1)
    XCTAssertEqual(result.next?.primary?.title, "AI 正在找题…")
    XCTAssertEqual(result.next?.isEnabled, false)
    XCTAssertEqual(result.next?.isWaiting, true)
    XCTAssertTrue(result.next?.secondary.isEmpty ?? false, "等待时没有别的事可先做")
  }

  func testPageWithoutMarksAsksToTickThatPhoto() throws {
    let needsPick = photo(3, .needsPick, job: "job-3")
    let result = WeekPlan.make(input(photos: ["job-1", "job-3"], items: 3, local: [needsPick]))
    XCTAssertEqual(result.steps[0].detail, "已拍 2 张", "已登记的照片与本机照片不重复计数")
    XCTAssertEqual(result.steps[1].detail, "第 3 张要你勾")
    XCTAssertEqual(result.steps[1].tone, .orange)
    XCTAssertEqual(result.next?.primary?.title, "勾第 3 张")
    XCTAssertEqual(result.next?.primary?.action, .openPick(taskID: try XCTUnwrap(needsPick.taskID)))
  }

  func testPhotosStillOnThePhoneAskToUpload() {
    let result = WeekPlan.make(input(local: [photo(1, .notUploaded)]))
    XCTAssertEqual(result.steps[1].detail, "1 张还没上传")
    XCTAssertEqual(result.next?.primary?.title, "上传照片")
    XCTAssertEqual(result.next?.primary?.action, .uploadPending)
    XCTAssertEqual(result.next?.caption, "照片还在手机上，传上去 AI 才能找题")
  }

  func testUnrecognisedPhotoDoesNotBlockButIsShownInOrange() {
    let result = WeekPlan.make(input(photos: ["job-1", "job-2"], items: 9, local: [photo(2, .failed, job: "job-2")]))
    XCTAssertTrue(result.steps[1].isDone, "没认出来的照片不挡路")
    XCTAssertEqual(result.steps[1].detail, "找到 9 道错题")
    XCTAssertEqual(result.steps[1].warning, "1 张没认出来")
    XCTAssertNil(result.next)
  }

  func testAllRecognisedShowsFoundCountAndNoNextButton() {
    let result = WeekPlan.make(input(photos: ["job-1"], items: 3))
    XCTAssertTrue(result.steps[0].isDone)
    XCTAssertEqual(result.steps[1].detail, "找到 3 道错题")
    XCTAssertTrue(result.steps[1].isDone)
    XCTAssertNil(result.currentIndex)
    XCTAssertNil(result.next, "复盘从题目详情进入，不再占清单步骤")
  }

  // MARK: - 没联网 / 服务器忙 / 连不上

  func testOfflineGreysOutServerStepsButNotShooting() {
    let shooting = WeekPlan.make(input(connection: .offline))
    XCTAssertEqual(shooting.next?.isEnabled, true, "拍照不需要服务器")
    XCTAssertEqual(shooting.next?.secondary.map(\.title), ["这周没发卷子，跳过"])
    let uploading = WeekPlan.make(input(connection: .offline, local: [photo(1, .notUploaded)]))
    XCTAssertEqual(uploading.stage, .checklist, "清单照常显示")
    XCTAssertEqual(uploading.next?.primary?.title, "上传照片", "按钮原文字，变灰")
    XCTAssertEqual(uploading.next?.isEnabled, false)
    XCTAssertEqual(uploading.next?.caption, "没联网，连上后再继续")
  }

  func testBusyAndFailedConnectionsExplainWhy() {
    let busy = WeekPlan.make(input(connection: .busy, local: [photo(1, .notUploaded)]))
    XCTAssertEqual(busy.next?.caption, "服务器有点忙，过一会儿再试")
    XCTAssertEqual(busy.next?.isEnabled, false)
    let failed = WeekPlan.make(input(connection: .failed, local: [photo(1, .notUploaded)]))
    XCTAssertEqual(failed.next?.caption, "连不上服务器，连上后再继续")
  }

  func testOfflineWhileWaitingForAIStopsTheSpinner() {
    let result = WeekPlan.make(input(connection: .offline, local: [photo(1, .finding, job: "job-1")]))
    XCTAssertEqual(result.next?.isWaiting, false)
    XCTAssertEqual(result.next?.isEnabled, false)
    XCTAssertEqual(result.next?.caption, "没联网，连上后再继续")
  }

  func testOfflineGreysOutThePickShortcut() {
    let result = WeekPlan.make(input(connection: .offline, photos: ["job-1"], items: 3, local: [photo(1, .needsPick, job: "job-1")]))
    XCTAssertEqual(result.next?.primary?.title, "勾第 1 张")
    XCTAssertEqual(result.next?.isEnabled, false)
    XCTAssertEqual(result.next?.caption, "没联网，连上后再继续")
  }

  // MARK: - 本机照片归类（与主页照片进度一致）

  private static let jobID = "3f7b69dc-9d37-4aaa-b965-bb61243445a0"
  private static let photoName = "00000000-0000-4000-8000-00000000000d.jpg"

  private func task(status: String, questionStatus: String? = nil, dismissed: Bool? = nil,
    pickDone: Bool? = nil) throws -> LocalRecognitionTask {
    let questions = questionStatus.map {
      [#"{"id":"a42b4eb2-12ff-499f-92de-e49d7cb36ef7","number":"1","revision":1,"status":"\#($0)","selectionEvidence":"unmarked","evidence":null,"verification":null,"questionMediaId":null,"diagramMediaIds":[],"error":null,"confirmedAt":null}"#]
    } ?? []
    let json = #"{"version":1,"id":"\#(Self.jobID)","revision":2,"photoName":"\#(Self.photoName)","sourceHash":"abc","sourceMediaId":"6ddc034b-b0f8-4288-b9c1-4f496cfb90df","status":"\#(status)","phase":"complete","inventoryWarnings":[],"questions":[\#(questions.joined(separator: ","))],"error":null,"createdAt":"2026-09-14T10:00:00.000Z","updatedAt":"2026-09-14T10:01:30.000Z"}"#
    let job = try RecognitionCodec.decoder().decode(RecognitionJob.self, from: Data(json.utf8))
    return LocalRecognitionTask(id: UUID(), photoName: Self.photoName, uploadName: Self.photoName,
      job: job, dismissedFromProgress: dismissed, pickDone: pickDone)
  }

  func testLocalPhotoStatesFollowThePhotoProgressRules() throws {
    XCTAssertEqual(WeekPlan.localState(task: nil, uploading: false), .notUploaded)
    let pending = LocalRecognitionTask(id: UUID(), photoName: Self.photoName, uploadName: Self.photoName)
    XCTAssertEqual(WeekPlan.localState(task: pending, uploading: false), .notUploaded)
    XCTAssertEqual(WeekPlan.localState(task: pending, uploading: true), .uploading)
    XCTAssertEqual(WeekPlan.localState(task: try task(status: "processing", questionStatus: "processing"), uploading: false), .finding)
    XCTAssertEqual(WeekPlan.localState(task: try task(status: "completed", questionStatus: "unselected"), uploading: false), .needsPick)
    XCTAssertNil(WeekPlan.localState(task: try task(status: "completed", questionStatus: "unselected", pickDone: true), uploading: false),
      "点过「这页没有错题」就走完了")
    XCTAssertNil(WeekPlan.localState(task: try task(status: "completed", questionStatus: "confirmed"), uploading: false))
    XCTAssertEqual(WeekPlan.localState(task: try task(status: "failed"), uploading: false), .failed)
    XCTAssertNil(WeekPlan.localState(task: try task(status: "failed", dismissed: true), uploading: false), "移除的失败照片不再算")
  }

  func testNextStepActionsThatNeedTheServer() {
    XCTAssertFalse(NextStepAction.capture.needsServer)
    XCTAssertFalse(NextStepAction.skipShoot.needsServer)
    XCTAssertFalse(NextStepAction.goHome.needsServer)
    XCTAssertFalse(NextStepAction.scan.needsServer)
    XCTAssertFalse(NextStepAction.rescan.needsServer)
    XCTAssertTrue(NextStepAction.uploadPending.needsServer)
    XCTAssertTrue(NextStepAction.openPick(taskID: UUID()).needsServer)
  }
}
