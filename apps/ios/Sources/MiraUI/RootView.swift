import SwiftUI
import MiraProtocol
import MiraStore

public struct MiraRootView: View {
    @Bindable private var store: MiraAppStore

    public init(store: MiraAppStore) {
        self.store = store
    }

    public var body: some View {
        Group {
            if !store.isPairedAndAuthorized {
                PairingOnboardingView(store: store)
            } else if let profile = store.activeProfile {
                ZStack(alignment: .top) {
                    MiraShellView(store: store, profile: profile)
                    connectionBanner
                }
                .sheet(isPresented: $store.isPresentingPairing) {
                    PairingOnboardingView(store: store, isSheet: true)
                }
            }
        }
    }

    @ViewBuilder
    private var connectionBanner: some View {
        if !store.isNetworkAvailable {
            bannerPill {
                Image(systemName: "wifi.slash")
                    .foregroundStyle(.orange)
                Text("网络已断开，等待恢复…")
                    .font(.caption.weight(.medium))
            }
        } else if case .reconnecting(let attempt) = store.connectionPhase {
            bannerPill {
                ProgressView()
                    .controlSize(.small)
                Text("正在重连 Mac (\(attempt))…")
                    .font(.caption.weight(.medium))
            }
        } else if let err = store.lastBannerError, !err.isEmpty {
            bannerPill {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange)
                Text(err)
                    .font(.caption)
                    .lineLimit(2)
                Button("关闭") {
                    store.lastBannerError = nil
                }
                .font(.caption.weight(.medium))
            }
        }
    }

    private func bannerPill<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 8) {
            content()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
        )
        .shadow(color: Color.black.opacity(0.08), radius: 8, y: 2)
        .padding(.top, 8)
        .padding(.horizontal, 16)
        .transition(.move(edge: .top).combined(with: .opacity))
        .animation(.easeInOut(duration: 0.18), value: store.isNetworkAvailable)
        .animation(.easeInOut(duration: 0.18), value: store.connectionPhase)
    }
}
