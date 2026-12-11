import SwiftUI

// 设置——连接设置。练习已整体下线：做题时段与原卷位置（/v2/settings）随之移除。

struct LoopSettingsView: View {
  @Environment(LoopStore.self) private var loopStore
  @Environment(\.dismiss) private var dismiss
  @State private var showConnection = false

  var body: some View {
    NavigationStack {
      Form {
        Section("连接") {
          Button("连接设置") { showConnection = true }
            .frame(minHeight: 44)
            .accessibilityIdentifier("settings-connection")
        }
        if let error = loopStore.lastError {
          Section {
            Text(error).foregroundStyle(CardTone.red.color)
              .accessibilityIdentifier("settings-error")
          }
        }
      }
      .navigationTitle("设置")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .topBarLeading) { Button("关闭") { dismiss() } } }
    }
    .sheet(isPresented: $showConnection) { PairingSettingsView() }
  }
}
