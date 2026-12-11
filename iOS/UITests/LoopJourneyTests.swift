import XCTest

/// v2 学生闭环的界面回归（合成服务器，不连真实服务、不调用 AI）。
/// 练习已整体下线：选题 / 打印 / 录结果 / 看结果的旅程随之移除，复盘从题目详情进入。
/// 每条用例独立的 `-test-session`，用 `-cloud-loopback` 把云模式指向进程内合成服务器。
/// 服务器的合成内容（题号、文案、状态流转）见 SyntheticRecognitionServer。
@MainActor
final class LoopJourneyTests: XCTestCase {

  /// 第 1 张照片登记后桥接出的 3 道题（与服务器合成内容一致）。
  static let item1 = "itm_0000000000010000"
  static let item2 = "itm_0000000000010001"
  static let item3 = "itm_0000000000010002"

  // MARK: - J1 拍照进错题本

  func testJ1PhotoIntoWeeklyItems() throws {
    let server = try SyntheticRecognitionServer()
    defer { server.stop() }
    let app = launch(server)
    XCTAssertTrue(app.staticTexts["connection-state-ready"].waitForExistence(timeout: 10))

    importPhoto(app)
    // 首次上传出现一次同意说明。
    XCTAssertTrue(app.staticTexts["这次将发送 1 张照片。"].waitForExistence(timeout: 5))
    let consent = app.buttons["consent-upload"]
    reveal(consent, in: app)
    XCTAssertTrue(consent.isEnabled)
    consent.tap()

    // 照片进度出现（正在上传/正在识别），随后消失（识别完成）。
    XCTAssertTrue(progressRow(app).waitForExistence(timeout: 10), "上传后照片进度应出现")
    let firstCard = app.buttons["item-card-\(Self.item1)"]
    XCTAssertTrue(firstCard.waitForExistence(timeout: 40), "本周错题应出现题目卡片")
    waitUntil("识别完成后照片进度行消失") { !progressRow(app).exists }

    // 再加一张：同意已记住，不再弹确认、自动上传。
    importPhoto(app)
    waitUntil("第二张照片自动上传（若再次询问同意则不会发出）") { server.uploadCount == 2 }
    XCTAssertFalse(app.buttons["consent-upload"].exists, "第二次加照片不再出现上传确认")

    // S2-R1：主页向上滚动后截图（XCTAttachment），人工核对状态栏区域是纯底色、没有内容叠上去。
    app.swipeUp()
    app.swipeUp()
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = "home-scrolled-statusbar"
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  // MARK: - J2 改与移出

  func testJ2DiscardUndoAndCorrection() throws {
    let server = try SyntheticRecognitionServer()
    defer { server.stop() }
    let app = launch(server)
    try importAndConsent(app)

    // 不是错题 → 卡片消失、撤销条出现 → 撤销后卡片回来。
    let card = app.buttons["item-card-\(Self.item1)"]
    reveal(app.buttons["item-discard-\(Self.item1)"], in: app)
    app.buttons["item-discard-\(Self.item1)"].tap()
    waitUntil("移出后卡片消失") { !card.exists }
    let undoBar = app.descendants(matching: .any)["undo-bar"]
    XCTAssertTrue(undoBar.waitForExistence(timeout: 5), "移出后出现撤销条")
    app.buttons["undo-discard"].tap()
    XCTAssertTrue(card.waitForExistence(timeout: 10), "撤销后卡片回来")

    // 不对，改一下 → 写一句 → 生成修改 → 看到改前改后 → 接受 → 面板自动关闭、卡片文字更新。
    app.buttons["item-correct-\(Self.item1)"].tap()
    let instruction = app.textFields["correction-instruction"]
    XCTAssertTrue(instruction.waitForExistence(timeout: 10))
    instruction.tap()
    instruction.typeText("题目求的是 y 不是 x")
    let generate = app.buttons["correction-generate"]
    XCTAssertTrue(generate.waitForExistence(timeout: 5))
    generate.tap()
    let accept = app.buttons["correction-accept"]
    XCTAssertTrue(accept.waitForExistence(timeout: 10), "生成修改后应出现改前改后与「接受修改」")
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "求 y 的值")).firstMatch.exists,
      "建议里应看到改后的文字")
    accept.tap()
    waitUntil("接受后修改面板自动关闭") { !accept.exists }
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "已知 x+y=1，求 y 的值。")).firstMatch.waitForExistence(timeout: 10),
      "主页卡片文字应更新为改后内容")

    // 自己动手改 → 改学科 → 保存 → 卡片更新。
    app.buttons["item-correct-\(Self.item1)"].tap()
    let direct = app.buttons["correction-direct"]
    XCTAssertTrue(direct.waitForExistence(timeout: 10))
    reveal(direct, in: app)
    direct.tap()
    let physics = app.buttons["物理"]
    XCTAssertTrue(physics.waitForExistence(timeout: 5))
    physics.tap()
    let save = app.buttons["correction-save-direct"]
    reveal(save, in: app)
    XCTAssertTrue(save.isEnabled, "改了学科后应可保存")
    save.tap()
    waitUntil("保存后修改面板自动关闭") { !save.exists }
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "物理")).firstMatch.waitForExistence(timeout: 10),
      "主页卡片应显示改后的学科")
  }

  // MARK: - J3 复盘（从题目详情进入）

  func testJ3ReflectFromItemDetail() throws {
    continueAfterFailure = false
    let server = try SyntheticRecognitionServer()
    defer { server.stop() }
    let stem = "合成题：解方程 x + 3 = 5。"
    let itemID = server.seedRegisteredQuestion(stem)
    let app = launch(server)
    let card = app.buttons["item-card-\(itemID)"]
    XCTAssertTrue(card.waitForExistence(timeout: 15),
      "合成错题应显示在本周；本次服务已收到 \(server.requestCount) 个请求、\(server.redeemCount) 次配对")
    reveal(card, in: app)
    card.tap()
    XCTAssertTrue(app.staticTexts[stem].waitForExistence(timeout: 10))

    let reflect = app.buttons["reflect-\(itemID)"]
    reveal(reflect, in: app)
    reflect.tap()
    XCTAssertTrue(app.staticTexts["followup-question"].waitForExistence(timeout: 10))
    let answer = app.textViews["followup-answer"]
    answer.tap()
    answer.typeText("I lost the sign.")
    dismissKeyboard(app)
    let send = app.buttons["followup-send"]
    reveal(send, in: app)
    send.tap()

    let field = app.descendants(matching: .any).matching(identifier: "reflection-summary").firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 10))
    let initialValue = field.value as? String ?? ""
    XCTAssertTrue(initialValue.isEmpty || initialValue == field.placeholderValue, "新复盘的总结由学生填写")
    let missing = app.staticTexts["reflection-missing"]
    for label in ["当时怎么了", "错在哪", "有没有把握"] {
      XCTAssertTrue(missing.label.contains(label), "新复盘应要求学生自己选择\(label)")
    }
    let submit = app.buttons["reflection-submit"]
    XCTAssertFalse(submit.isEnabled)
    XCTAssertNil(server.savedReflection(for: itemID))

    let state = app.buttons["reflect-state-时间不足"]
    let cause = app.buttons["reflect-cause-计算"]
    let confidence = app.buttons["reflect-mastery-2"]
    for choice in [state, cause, confidence] {
      reveal(choice, in: app)
      if choice.frame.maxY > app.frame.maxY - choice.frame.height / 2 { app.swipeUp() }
      choice.tap()
      XCTAssertTrue(choice.isSelected, "学生点选的选项应显示为已选：\(choice.identifier)")
    }
    XCTAssertTrue(submit.isEnabled)
    let note = "I will check the sign."
    for _ in 0..<6 where !field.isHittable { app.swipeDown() }
    field.tap()
    field.typeText(note)
    let keyboard = app.keyboards.firstMatch
    for _ in 0..<6 {
      if submit.isHittable && (!keyboard.exists || submit.frame.maxY < keyboard.frame.minY) { break }
      app.swipeUp()
    }
    XCTAssertNil(server.savedReflection(for: itemID), "只有点击提交才能保存复盘")
    submit.tap()

    waitUntil("学生填写的原话已保存") { server.savedReflection(for: itemID)?["summary"] as? String == note }
    let saved = try XCTUnwrap(server.savedReflection(for: itemID))
    XCTAssertEqual(saved["attemptState"] as? String, "时间不足")
    XCTAssertEqual(saved["cause"] as? String, "计算")
    XCTAssertEqual(saved["masteryFeeling"] as? Int, 2)
    XCTAssertEqual(saved["adoptedAi"] as? Bool, false)
    XCTAssertTrue(reflect.waitForExistence(timeout: 10), "提交后返回原题详情")
    XCTAssertEqual(reflect.label, "再看一下为什么错")
    reveal(reflect, in: app)
    reflect.tap()
    XCTAssertTrue(field.waitForExistence(timeout: 10))
    XCTAssertEqual(field.value as? String, note, "再打开显示学生保存的总结")
    XCTAssertTrue(state.isSelected)
    XCTAssertTrue(cause.isSelected)
    XCTAssertEqual(server.savedReflection(for: itemID) as NSDictionary?, saved as NSDictionary)
    XCTAssertEqual(server.followupAskCount, 1, "重开已保存的复盘应直接显示上次记录")
    XCTAssertFalse(server.requestedLegacyPractice)
  }

  func testHistoricalQuestionRemainsReadableFromNotebook() throws {
    try assertHistoricalQuestionHasNoReflectionEntry(status: "stably_mastered", savedNote: "My original note about the sign.")
  }

  func testQuestionFromOldPracticePacketHasNoReflectionEntry() throws {
    try assertHistoricalQuestionHasNoReflectionEntry(status: "packet_generated", savedNote: nil)
  }

  private func assertHistoricalQuestionHasNoReflectionEntry(status: String, savedNote: String?) throws {
    continueAfterFailure = false
    let server = try SyntheticRecognitionServer()
    defer { server.stop() }
    let stem = "此前收录的合成题：求 x 的值。"
    let itemID = server.seedRegisteredQuestion(stem, previousWeek: true, status: status, savedSummary: savedNote)
    let originalRecord = server.savedReflection(for: itemID) as NSDictionary?
    let app = launch(server)
    openOlderQuestion(itemID, stem: stem, in: app)
    XCTAssertFalse(app.staticTexts["稳了"].exists)
    XCTAssertFalse(app.buttons["reflect-\(itemID)"].exists, "\(status) 历史题详情不应提供复盘入口")
    let stored = server.savedReflection(for: itemID) as NSDictionary?
    XCTAssertEqual(stored?["summary"] as? String, savedNote)
    XCTAssertEqual(stored, originalRecord)
    XCTAssertEqual(server.followupAskCount, 0)
    XCTAssertFalse(server.requestedLegacyPractice)
  }

  func testPastEligibleQuestionReopensStudentNote() throws {
    continueAfterFailure = false
    let server = try SyntheticRecognitionServer()
    defer { server.stop() }
    let stem = "上周记录的合成题：算出 x − 1。"
    let note = "I forgot the minus sign."
    let itemID = server.seedRegisteredQuestion(stem, previousWeek: true, status: "eligible_for_review", savedSummary: note)
    let saved = try XCTUnwrap(server.savedReflection(for: itemID))
    let app = launch(server)
    openOlderQuestion(itemID, stem: stem, in: app)
    let previous = app.buttons["reflect-\(itemID)"]
    reveal(previous, in: app)
    previous.tap()
    let summary = app.descendants(matching: .any).matching(identifier: "reflection-summary").firstMatch
    XCTAssertTrue(summary.waitForExistence(timeout: 10))
    XCTAssertEqual(summary.value as? String, note)
    XCTAssertTrue(app.buttons["reflect-state-时间不足"].isSelected)
    XCTAssertTrue(app.buttons["reflect-cause-计算"].isSelected)
    XCTAssertEqual(saved["masteryFeeling"] as? Int, 1)
    XCTAssertEqual(server.savedReflection(for: itemID) as NSDictionary?, saved as NSDictionary)
    XCTAssertEqual(server.followupAskCount, 0, "看旧记录时无需发起新追问")
    XCTAssertFalse(server.requestedLegacyPractice)
  }

  // MARK: - J5 离线与重启

  func testJ5OfflineRestartShowsCacheAndDiscardFailsGracefully() throws {
    let server = try SyntheticRecognitionServer()
    let session = UUID().uuidString
    let app = launch(server, session: session)
    try importAndConsent(app)
    XCTAssertTrue(app.buttons["item-card-\(Self.item1)"].waitForExistence(timeout: 10))

    // 有数据后停掉合成服务器并重启 App。
    server.stop()
    app.terminate()
    app.launchArguments = ["-test-session", session, "-cloud-loopback", "http://127.0.0.1:\(server.port)"]
    app.launch()

    // 主页显示上次保存的内容并标注是缓存。
    XCTAssertTrue(app.staticTexts["cache-note"].waitForExistence(timeout: 15), "离线重启后标注是缓存")
    XCTAssertTrue(app.buttons["item-card-\(Self.item1)"].waitForExistence(timeout: 10),
      "离线重启后仍显示上次保存的题目卡片")

    // 此时点「不是错题」给出连接提示而不是崩溃。
    reveal(app.buttons["item-discard-\(Self.item1)"], in: app)
    app.buttons["item-discard-\(Self.item1)"].tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "暂时连不上")).firstMatch.waitForExistence(timeout: 10),
      "离线操作给出连接提示")
    XCTAssertEqual(app.state, .runningForeground, "离线操作不得崩溃")
    XCTAssertTrue(app.buttons["item-card-\(Self.item1)"].exists, "操作失败后卡片仍在")
  }

  // MARK: - J6 自己勾错题（无批改痕迹的页）

  /// S2：无痕迹情形由服务器开关控制（unmarkedPages），不影响 J1–J5 的默认情形。
  /// 无痕迹页的 3 道候选题（与服务器合成内容一致）。
  static let pickItem2 = "itm_0000000000010001"  // 第 2 题勾入后桥接出的错题
  static let pickItem3 = "itm_0000000000010002"  // 第 3 题
  /// 无痕迹页的照片行标题（设计稿 §5：只留这一行，主页错题区不再同时说「正在识别」）。
  static let noMarksRow = "这页没有批改痕迹，点「勾出错题」自己勾"

  func testJ6PickWrongQuestionsFromUnmarkedPage() throws {
    let server = try SyntheticRecognitionServer(unmarkedPages: true)
    defer { server.stop() }
    let app = launch(server)
    XCTAssertTrue(app.staticTexts["connection-state-ready"].waitForExistence(timeout: 10))

    importPhoto(app)
    XCTAssertTrue(app.staticTexts["这次将发送 1 张照片。"].waitForExistence(timeout: 5))
    let consent = app.buttons["consent-upload"]
    reveal(consent, in: app)
    consent.tap()

    // 找题完成：这页一道自动题都没有 → 照片进度出现「这页没有批改痕迹…」。
    XCTAssertTrue(app.staticTexts[Self.noMarksRow].waitForExistence(timeout: 30),
      "无痕迹页到终态后应提示勾出错题")

    // 勾出错题 → 输入「1」再续输入「5」：第 1 题先勾上、合成「15」后自动取消，
    // 并提示「这页没找到第 15 题」（合成页只有 3 道题）。清空后输入「2」勾上第 2 题；再手点第 3 题。
    let pick = app.buttons.matching(NSPredicate(
      format: "identifier BEGINSWITH %@ AND label == %@", "photo-pick-", "勾出错题")).firstMatch
    XCTAssertTrue(pick.waitForExistence(timeout: 5))
    pick.tap()
    let input = app.textFields["pick-input"]
    XCTAssertTrue(input.waitForExistence(timeout: 5), "勾选面板应出现")
    input.tap()
    input.typeText("1")
    XCTAssertTrue(app.buttons.matching(NSPredicate(
      format: "identifier BEGINSWITH %@ AND label == %@", "pick-row-", "第 1 题，已选")).firstMatch
        .waitForExistence(timeout: 5), "输入 1 后第 1 题被勾上")
    input.typeText("5")
    XCTAssertTrue(app.buttons.matching(NSPredicate(
      format: "identifier BEGINSWITH %@ AND label == %@", "pick-row-", "第 1 题，未选")).firstMatch
        .waitForExistence(timeout: 5), "「1」变成「15」后第 1 题自动取消")
    XCTAssertTrue(app.staticTexts["这页没找到第 15 题"].waitForExistence(timeout: 5),
      "第 15 题不在这页，应提示没找到")
    // 清空输入框（退格删掉已输入的字符）。
    let typed = input.value as? String ?? ""
    if !typed.isEmpty {
      input.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: typed.count))
    }
    input.typeText("2")
    XCTAssertTrue(app.buttons.matching(NSPredicate(
      format: "identifier BEGINSWITH %@ AND label == %@", "pick-row-", "第 2 题，已选")).firstMatch
        .waitForExistence(timeout: 5), "输入 2 后第 2 题被勾上")
    let row3 = app.buttons.matching(NSPredicate(
      format: "identifier BEGINSWITH %@ AND label == %@", "pick-row-", "第 3 题，未选")).firstMatch
    reveal(row3, in: app)
    row3.tap()

    // 按钮显示「把这 2 道加入错题本」→ 提交 → 面板关闭。
    let confirm = app.buttons["pick-confirm"]
    XCTAssertTrue(confirm.waitForExistence(timeout: 5))
    XCTAssertEqual(confirm.label, "把这 2 道加入错题本")
    confirm.tap()
    waitUntil("提交成功后面板关闭") { !confirm.exists }

    // 勾入的 2 道读完后进本周错题；照片进度里这张消失；还剩 1 道 → 出现补选入口。
    XCTAssertTrue(app.buttons["item-card-\(Self.pickItem2)"].waitForExistence(timeout: 40),
      "勾入的第 2 题应出现在本周错题")
    XCTAssertTrue(app.buttons["item-card-\(Self.pickItem3)"].waitForExistence(timeout: 10),
      "勾入的第 3 题应出现在本周错题")
    XCTAssertFalse(app.staticTexts[Self.noMarksRow].exists, "勾过后提示行消失")
    XCTAssertTrue(app.buttons["pick-missed"].waitForExistence(timeout: 10),
      "还剩 1 道没选，应出现「漏了题？从照片里补选」")

    // 另一张无痕迹照片：点「这页没有错题」→ 该行消失，错题数不变。
    importPhoto(app)
    waitUntil("第二张照片自动上传（同意已记住）") { server.uploadCount == 2 }
    XCTAssertTrue(app.staticTexts[Self.noMarksRow].waitForExistence(timeout: 30),
      "第二张无痕迹页同样提示勾出错题")
    let pickDone = app.buttons.matching(NSPredicate(
      format: "identifier BEGINSWITH %@", "photo-pickdone-")).firstMatch
    reveal(pickDone, in: app)
    pickDone.tap()
    waitUntil("「这页没有错题」后该行消失") { !app.staticTexts[Self.noMarksRow].exists }
    XCTAssertEqual(app.buttons.matching(NSPredicate(
      format: "identifier BEGINSWITH %@", "item-card-")).count, 2, "错题数不变")
  }

  // MARK: - 公共步骤

  private func launch(_ server: SyntheticRecognitionServer, session: String = UUID().uuidString) -> XCUIApplication {
    let app = XCUIApplication()
    app.launchArguments = ["-test-session", session, "-cloud-loopback", "http://127.0.0.1:\(server.port)"]
    app.launch()
    return app
  }

  private func openOlderQuestion(_ itemID: String, stem: String, in app: XCUIApplication) {
    let older = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "更早的错题")).firstMatch
    XCTAssertTrue(older.waitForExistence(timeout: 15))
    reveal(older, in: app)
    older.tap()
    let card = app.buttons["item-card-\(itemID)"]
    XCTAssertTrue(card.waitForExistence(timeout: 10))
    reveal(card, in: app)
    card.tap()
    XCTAssertTrue(app.staticTexts[stem].waitForExistence(timeout: 10), "以前的错题仍可在错题本打开")
  }

  /// 从相册加一张照片，并在首次上传确认上点「同意上传并识别」，等到本周错题出现卡片。
  private func importAndConsent(_ app: XCUIApplication) throws {
    XCTAssertTrue(app.staticTexts["connection-state-ready"].waitForExistence(timeout: 10))
    importPhoto(app)
    XCTAssertTrue(app.staticTexts["这次将发送 1 张照片。"].waitForExistence(timeout: 5))
    let consent = app.buttons["consent-upload"]
    reveal(consent, in: app)
    consent.tap()
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "item-card-")).firstMatch.waitForExistence(timeout: 40),
      "识别完成后本周错题应出现题目卡片")
  }

  private func importPhoto(_ app: XCUIApplication) {
    app.buttons["add-photos"].tap()
    let photo = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
    XCTAssertTrue(photo.waitForExistence(timeout: 10))
    photo.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    let add = app.buttons["Done"].firstMatch
    XCTAssertTrue(add.waitForExistence(timeout: 5))
    add.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
  }

  private func progressRow(_ app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any)
      .matching(NSPredicate(format: "identifier BEGINSWITH %@", "photo-progress-")).firstMatch
  }

  private func dismissKeyboard(_ app: XCUIApplication) {
    if app.keyboards.count > 0 { app.swipeDown() }
  }

  private func back(_ app: XCUIApplication) {
    let button = app.navigationBars.buttons.firstMatch
    XCTAssertTrue(button.waitForExistence(timeout: 5), "应能返回上一页")
    button.tap()
  }

  /// 滚到元素能点到为止。第 1 期起每屏底部有固定的下一步按钮：isHittable 不管它是否盖住元素，
  /// 所以还要求元素整个在下一步按钮上方。
  private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
    for _ in 0..<8 {
      if element.exists && element.isHittable && !coveredByNextStepBar(element, in: app) { break }
      app.swipeUp()
    }
  }

  private func coveredByNextStepBar(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
    let bar = app.otherElements["next-step-bar"]
    guard bar.exists else { return false }
    // 下一步按钮自己里面的元素不算被盖住。
    if bar.frame.contains(element.frame) { return false }
    return element.frame.maxY > bar.frame.minY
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
