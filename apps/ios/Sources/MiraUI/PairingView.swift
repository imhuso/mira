import SwiftUI
import MiraProtocol
import MiraStore
#if os(iOS)
import AVFoundation
import UIKit
#endif

public struct PairingOnboardingView: View {
    @Bindable var store: MiraAppStore
    private let isSheet: Bool
    @State private var manualUri: String = ""
    @State private var macName: String = ""
    @State private var deviceName: String = Self.defaultDeviceName()
    @State private var isPairing = false
    @State private var errorMessage: String?
    @State private var showScanner = false

    public init(store: MiraAppStore, isSheet: Bool = false) {
        self.store = store
        self.isSheet = isSheet
    }

    private static func defaultDeviceName() -> String {
        #if os(iOS)
        return UIDevice.current.name
        #else
        return Host.current().localizedName ?? "Mira Client"
        #endif
    }

    public var body: some View {
        NavigationStack {
            Form {
                if let banner = store.lastBannerError {
                    Section {
                        Label(banner, systemImage: "shield.slash")
                            .foregroundStyle(.red)
                            .font(.footnote)
                    }
                }

                if !store.profiles.isEmpty {
                    Section("已配对的 Mac") {
                        ForEach(store.profiles) { profile in
                            HStack {
                                Button {
                                    Task { await store.switchActiveMac(profileId: profile.id) }
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(profile.name)
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(.primary)
                                            Text("\(profile.host):\(profile.port)")
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        if profile.id == store.activeProfile?.id {
                                            Image(systemName: "checkmark")
                                                .foregroundStyle(.tint)
                                                .font(.footnote.weight(.semibold))
                                        }
                                    }
                                }
                            }
                            .swipeActions(edge: .trailing) {
                                Button(role: .destructive) {
                                    Task { await store.removeProfile(profileId: profile.id) }
                                } label: {
                                    Label("移除", systemImage: "trash")
                                }
                            }
                        }
                    }
                }

                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("连接你的 Mac")
                            .font(.headline)
                        Text("在桌面端「设置 → 远程访问与设备」或终端运行 `mira device pair begin` 生成二维码，确保手机已连接 Tailscale。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 4)

                    #if os(iOS)
                    Button {
                        showScanner = true
                    } label: {
                        Label("扫描配对二维码", systemImage: "qrcode.viewfinder")
                            .frame(maxWidth: .infinity, alignment: .center)
                            .fontWeight(.medium)
                    }
                    #endif
                }

                Section("手动输入配对链接") {
                    TextField("mira-pair://100.100.1.10:43192?code=…&fp=…", text: $manualUri)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)
                        #endif
                        .font(.system(.footnote, design: .monospaced))

                    TextField("Mac 备注名称（可选，如 家里 Mac Studio）", text: $macName)
                    TextField("本机名称", text: $deviceName)

                    Button {
                        Task { await performPair(uri: manualUri) }
                    } label: {
                        if isPairing {
                            ProgressView().frame(maxWidth: .infinity)
                        } else {
                            Text("完成配对")
                                .frame(maxWidth: .infinity)
                                .fontWeight(.medium)
                        }
                    }
                    .disabled(isPairing || manualUri.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle(isSheet ? "切换或配对 Mac" : "Mira 配对")
            .toolbar {
                if isSheet {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("完成") {
                            store.isPresentingPairing = false
                        }
                    }
                }
            }
            #if os(iOS)
            .sheet(isPresented: $showScanner) {
                NavigationStack {
                    QrCameraScannerRepresentable { scanned in
                        showScanner = false
                        manualUri = scanned
                        Task { await performPair(uri: scanned) }
                    }
                    .ignoresSafeArea()
                    .navigationTitle("扫描二维码")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("取消") { showScanner = false }
                        }
                    }
                }
            }
            #endif
        }
    }

    private func performPair(uri: String) async {
        isPairing = true
        errorMessage = nil
        do {
            try await store.pairNewMac(
                pairUriString: uri,
                coreDisplayName: macName,
                deviceName: deviceName
            )
        } catch {
            print("[mira] pairing failed: \(error)")
            errorMessage = error.localizedDescription
        }
        isPairing = false
    }
}

#if os(iOS)
struct QrCameraScannerRepresentable: UIViewControllerRepresentable {
    let onCodeScanned: (String) -> Void

    func makeUIViewController(context: Context) -> ScannerViewController {
        let vc = ScannerViewController()
        vc.onCodeScanned = onCodeScanned
        return vc
    }

    func updateUIViewController(_ uiViewController: ScannerViewController, context: Context) {}

    final class ScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
        var onCodeScanned: ((String) -> Void)?
        private let captureSession = AVCaptureSession()
        private var previewLayer: AVCaptureVideoPreviewLayer?
        private var didEmit = false

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            guard let videoDevice = AVCaptureDevice.default(for: .video),
                  let videoInput = try? AVCaptureDeviceInput(device: videoDevice),
                  captureSession.canAddInput(videoInput) else {
                return
            }
            captureSession.addInput(videoInput)

            let metadataOutput = AVCaptureMetadataOutput()
            guard captureSession.canAddOutput(metadataOutput) else { return }
            captureSession.addOutput(metadataOutput)
            metadataOutput.setMetadataObjectsDelegate(self, queue: .main)
            metadataOutput.metadataObjectTypes = [.qr]

            let layer = AVCaptureVideoPreviewLayer(session: captureSession)
            layer.frame = view.layer.bounds
            layer.videoGravity = .resizeAspectFill
            view.layer.addSublayer(layer)
            self.previewLayer = layer

            DispatchQueue.global(qos: .userInitiated).async { [captureSession] in
                captureSession.startRunning()
            }
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            previewLayer?.frame = view.layer.bounds
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            if captureSession.isRunning {
                captureSession.stopRunning()
            }
        }

        func metadataOutput(
            _ output: AVCaptureMetadataOutput,
            didOutput metadataObjects: [AVMetadataObject],
            from connection: AVCaptureConnection
        ) {
            guard !didEmit,
                  let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
                  let value = obj.stringValue,
                  value.lowercased().hasPrefix("mira-pair://") else {
                return
            }
            didEmit = true
            captureSession.stopRunning()
            onCodeScanned?(value)
        }
    }
}
#endif
