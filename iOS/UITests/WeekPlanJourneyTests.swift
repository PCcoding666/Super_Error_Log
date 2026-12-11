import XCTest

/// 「今天」卡与底部下一步按钮的界面回归（合成服务器，不连真实服务、不调用 AI）。
/// 练习已整体下线：清单只剩拍卷子与勾错题；复盘从题目详情进入（见 LoopJourneyTests J3）。
/// J7：在合成服务器上只按下一步按钮走完本周清单。
/// 题目、照片、日期都是合成的；不用 LiveTourTests。
@MainActor
final class WeekPlanJourneyTests: XCTestCase {

  // MARK: - J7 只按下一步按钮走完本周清单

  /// 主页上的每一次推进都只点底部下一步按钮（主按钮或它下面的次要按钮）；不点清单行、返回键。
  /// 下面几处不是下一步按钮、但没法替他点：系统相册（选一张、点完成）、第一次上传前的说明（必须他自己同意）。
  func testJ7ChecklistWithOnlyTheNextStepButton() throws {
    let server = try SyntheticRecognitionServer()
    defer { server.stop() }
    let app = launch(server)
    XCTAssertTrue(app.staticTexts["connection-state-ready"].waitForExistence(timeout: 10))

    // 第 1 步：拍第一页（模拟器没有相机 → 打开相册）。
    XCTAssertTrue(app.staticTexts["today-header"].waitForExistence(timeout: 10))
    XCTAssertEqual(app.staticTexts["today-header"].label, "今天大约 5 分钟，一共 2 步")
    let primary = app.buttons["next-step-primary"]
    XCTAssertEqual(primary.label, "拍第一页")
    XCTAssertEqual(app.staticTexts["next-step-caption"].label, "第 1 步，共 2 步 · 大约 2 分钟")
    shot(app, "j7-01-checklist")
    primary.tap()
    pickOnePhotoInSystemPicker(app)
    XCTAssertTrue(app.staticTexts["这次将发送 1 张照片。"].waitForExistence(timeout: 10), "第一次上传前先给他看说明")
    let consent = app.buttons["consent-upload"]
    reveal(consent, in: app)
    consent.tap()

    // 第 2 步：AI 找题 → 找完了清单两步都打勾，不再有下一步按钮（复盘从题目详情进入）。
    waitUntil("找完题后清单做完", timeout: 60) { !primary.exists }
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "找到 3 道错题")).firstMatch.waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "item-card-")).firstMatch.exists,
      "本周错题照常出现")
    XCTAssertEqual(app.navigationBars.buttons.count, 0, "一直留在今天（没有推入页）")
    shot(app, "j7-02-all-done")
  }

  // MARK: - 首页的状态

  /// 先连上（第一次打开）。不带合成服务器参数启动，不发任何网络请求。
  func testStageConnectFirstLaunch() {
    let app = XCUIApplication()
    app.launchArguments = ["-test-session", UUID().uuidString]
    app.launch()
    XCTAssertTrue(app.descendants(matching: .any)["today-connect"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "先连上服务器")).firstMatch.exists)
    XCTAssertEqual(app.buttons["next-step-primary"].label, "扫码连接")
    XCTAssertEqual(app.staticTexts["next-step-caption"].label, "这一步要大人帮一下")
    shot(app, "stage-1-connect")
  }

  /// 本周清单（第一次用，什么都没有：步骤 1 高亮，没有空白页）。
  func testStageChecklistFirstUse() throws {
    let server = try SyntheticRecognitionServer()
    defer { server.stop() }
    let app = launch(server)
    XCTAssertTrue(app.staticTexts["today-header"].waitForExistence(timeout: 15))
    XCTAssertEqual(app.staticTexts["today-header"].label, "今天大约 5 分钟，一共 2 步")
    XCTAssertEqual(app.buttons["next-step-primary"].label, "拍第一页")
    XCTAssertTrue(app.buttons["next-step-secondary-skipShoot"].exists)
    shot(app, "stage-2-checklist")
  }

  /// 这周没发卷子：跳过拍照后清单做完，没有下一步按钮。
  func testSkipShootFinishesTheChecklist() throws {
    let server = try SyntheticRecognitionServer()
    defer { server.stop() }
    let app = launch(server)
    XCTAssertTrue(app.staticTexts["today-header"].waitForExistence(timeout: 15))
    app.buttons["next-step-secondary-skipShoot"].tap()
    waitUntil("跳过拍照后清单做完") { !app.buttons["next-step-primary"].exists }
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "这周没有新卷子")).firstMatch.exists)
    shot(app, "stage-2b-skip-shoot")
  }

  // MARK: - 没联网 / 连接失效

  /// 连不上服务器（合成服务器停掉后重开）：清单照常显示，注明是保存的内容；要服务器的下一步变灰并说明。
  /// 用无痕迹页：找完题后停在「勾第 1 张」（要服务器），重启后这一状态还在。
  func testWrongDayServerUnreachableShowsSavedContent() throws {
    let server = try SyntheticRecognitionServer(unmarkedPages: true)
    let session = UUID().uuidString
    let app = launch(server, session: session)
    try importAndConsent(app)
    let primary = app.buttons["next-step-primary"]
    waitUntil("找完题后要他勾", timeout: 60) { primary.label == "勾第 1 张" && primary.isEnabled }

    server.stop()
    app.terminate()
    app.launchArguments = ["-test-session", session, "-cloud-loopback", "http://127.0.0.1:\(server.port)"]
    app.launch()
    XCTAssertTrue(app.staticTexts["today-offline"].waitForExistence(timeout: 20), "注明显示的是保存的内容")
    XCTAssertTrue(app.staticTexts["today-offline"].label.contains("显示的是"))
    XCTAssertTrue(app.staticTexts["today-header"].exists, "清单照常显示")
    waitUntil("要服务器的下一步变灰") { primary.exists && !primary.isEnabled }
    XCTAssertEqual(primary.label, "勾第 1 张", "按钮原文字，变灰")
    XCTAssertEqual(app.staticTexts["next-step-caption"].label, "连不上服务器，连上后再继续")
    shot(app, "wrong-3-server-unreachable")
  }

  /// 连接失效（要重新扫码）：今天卡说清楚要大人帮，下一步按钮是「重新扫码」。
  func testWrongDayConnectionExpired() throws {
    let server = try SyntheticRecognitionServer(cloudHealth: .unauthorized)
    defer { server.stop() }
    let app = launch(server)
    XCTAssertTrue(app.descendants(matching: .any)["today-connect"].waitForExistence(timeout: 15))
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "需要重新扫码")).firstMatch.exists)
    XCTAssertEqual(app.buttons["next-step-primary"].label, "重新扫码")
    shot(app, "wrong-4-connection-expired")
  }

  // MARK: - 公共步骤

  private func launch(_ server: SyntheticRecognitionServer, session: String = UUID().uuidString) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchArguments = ["-test-session", session, "-cloud-loopback", "http://127.0.0.1:\(server.port)"]
    app.launch()
    return app
  }

  private func importAndConsent(_ app: XCUIApplication) throws {
    XCTAssertTrue(app.staticTexts["connection-state-ready"].waitForExistence(timeout: 10))
    let add = app.buttons["add-photos"]
    reveal(add, in: app)
    add.tap()
    pickOnePhotoInSystemPicker(app)
    XCTAssertTrue(app.staticTexts["这次将发送 1 张照片。"].waitForExistence(timeout: 10))
    let consent = app.buttons["consent-upload"]
    reveal(consent, in: app)
    consent.tap()
  }

  /// 系统相册：选第一张（模拟器自带的样例照片），点确认（iOS 26 上叫 Done，iOS 18 上叫 Add）。
  private func pickOnePhotoInSystemPicker(_ app: XCUIApplication) {
    let photo = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
    XCTAssertTrue(photo.waitForExistence(timeout: 10), "系统相册应打开")
    photo.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    let confirm = app.buttons.matching(NSPredicate(format: "identifier IN %@ OR label IN %@",
      ["Done", "Add"], ["Done", "Add"])).firstMatch
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), "相册的确认按钮")
    confirm.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
  }

  private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
    for _ in 0..<8 {
      if element.exists && element.isHittable && !coveredByNextStepBar(element, in: app) { break }
      app.swipeUp()
    }
  }

  private func coveredByNextStepBar(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
    let bar = app.otherElements["next-step-bar"]
    guard bar.exists else { return false }
    if bar.frame.contains(element.frame) { return false }
    return element.frame.maxY > bar.frame.minY
  }

  private func shot(_ app: XCUIApplication, _ name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  private func waitUntil(_ description: String, timeout: TimeInterval = 20, _ predicate: () -> Bool) {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if predicate() { return }
      RunLoop.current.run(until: Date().addingTimeInterval(0.2))
    }
    XCTFail(description)
  }
}
