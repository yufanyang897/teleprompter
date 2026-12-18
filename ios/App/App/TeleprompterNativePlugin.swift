import Foundation
import UIKit
import AVFoundation
import AVKit
import Speech
import Photos
import Capacitor

/**
 * 星宫提词器 iOS 原生桥接插件（与 Android TeleprompterNative 接口完全一致）：
 * 1. 剪映同款原生 AVPictureInPictureController 悬浮提词（支持在苹果相机/抖音/快手上稳定悬浮）
 * 2. 原生 Apple SFSpeechRecognizer 连续语音识别（AI 语音跟读 & 语音输入）
 * 3. 原生 AVSpeechSynthesizer 离线合成真实音频 WAV（驱动数字人真实音频口型 + 有声录制）
 * 4. 原生 PHPhotoLibrary 一键直接保存视频到 iPhone 照片相册
 * 5. 一键拉起第三方拍摄 App（抖音/快手/剪映/小红书/B站）
 */
@objc(TeleprompterNativePlugin)
public class TeleprompterNativePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TeleprompterNativePlugin"
    public let jsName = "TeleprompterNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "requestMediaPermissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkOverlayPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestOverlayPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startFloating", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateFloating", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "controlFloating", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopFloating", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isFloatingRunning", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "launchExternalApp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startSpeechRecognition", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopSpeechRecognition", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "synthesizeNativeTts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveVideoToGallery", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setHardwareKeyControl", returnType: CAPPluginReturnPromise),
    ]

    private let speechAudioEngine = AVAudioEngine()
    private var speechRecognizer: SFSpeechRecognizer?
    private var speechRequest: SFSpeechAudioBufferRecognitionRequest?
    private var speechTask: SFSpeechRecognitionTask?
    private var isSpeechRunning = false
    private let synthesizer = AVSpeechSynthesizer()

    // ==================== 1. 权限 ====================

    @objc func requestMediaPermissions(_ call: CAPPluginCall) {
        let group = DispatchGroup()
        var camGranted = false
        var micGranted = false

        group.enter()
        AVCaptureDevice.requestAccess(for: .video) { ok in
            camGranted = ok
            group.leave()
        }
        group.enter()
        AVCaptureDevice.requestAccess(for: .audio) { ok in
            micGranted = ok
            group.leave()
        }
        group.notify(queue: .main) {
            call.resolve(["granted": camGranted && micGranted])
        }
    }

    @objc func checkOverlayPermission(_ call: CAPPluginCall) {
        let supported = AVPictureInPictureController.isPictureInPictureSupported()
        call.resolve(["granted": supported])
    }

    @objc func requestOverlayPermission(_ call: CAPPluginCall) {
        call.resolve(["opened": false])
    }

    // ==================== 2. 剪映同款原生画中画悬浮窗 ====================

    @objc func startFloating(_ call: CAPPluginCall) {
        guard let rootView = bridge?.viewController?.view else {
            call.resolve(["started": false])
            return
        }
        let text = call.getString("text") ?? ""
        let fontSize = CGFloat(call.getFloat("fontSize") ?? 18)
        let speed = CGFloat(call.getFloat("speed") ?? 1.5)
        let mirror = call.getBool("mirror") ?? false
        let textColor = call.getString("textColor") ?? "#ffffff"

        TeleprompterPiPManager.shared.start(
            in: rootView,
            text: text,
            fontSize: fontSize,
            speed: speed,
            mirror: mirror,
            textColorHex: textColor
        ) { ok, errMsg in
            var ret: [String: Any] = ["started": ok]
            if let m = errMsg { ret["error"] = m }
            call.resolve(ret)
        }
    }

    @objc func updateFloating(_ call: CAPPluginCall) {
        let text = call.getString("text")
        let fontSize = call.getFloat("fontSize").map { CGFloat($0) }
        let speed = call.getFloat("speed").map { CGFloat($0) }
        let mirror = call.getBool("mirror")
        let textColor = call.getString("textColor")
        TeleprompterPiPManager.shared.update(
            text: text, fontSize: fontSize, speed: speed, mirror: mirror, textColorHex: textColor
        )
        call.resolve()
    }

    @objc func controlFloating(_ call: CAPPluginCall) {
        let action = call.getString("action") ?? ""
        TeleprompterPiPManager.shared.control(action: action)
        call.resolve()
    }

    @objc func stopFloating(_ call: CAPPluginCall) {
        TeleprompterPiPManager.shared.stop()
        call.resolve()
    }

    @objc func isFloatingRunning(_ call: CAPPluginCall) {
        call.resolve(["running": TeleprompterPiPManager.shared.isRunning])
    }

    // ==================== 3. 拉起外部拍摄 App ====================

    @objc func launchExternalApp(_ call: CAPPluginCall) {
        let app = call.getString("app") ?? ""
        let schemes: [String: String] = [
            "douyin": "snssdk1128://",
            "kuaishou": "kwai://",
            "cut": "jianying://",
            "jianying": "jianying://",
            "xhs": "xhsdiscover://",
            "bilibili": "bilibili://",
        ]
        guard let urlStr = schemes[app], let url = URL(string: urlStr) else {
            call.resolve(["launched": false])
            return
        }
        DispatchQueue.main.async {
            if UIApplication.shared.canOpenURL(url) {
                UIApplication.shared.open(url, options: [:]) { ok in
                    call.resolve(["launched": ok])
                }
            } else {
                call.resolve(["launched": false])
            }
        }
    }

    // ==================== 4. Apple 原生语音识别（AI 语音跟读） ====================

    @objc func startSpeechRecognition(_ call: CAPPluginCall) {
        let lang = call.getString("lang") ?? "zh-CN"
        SFSpeechRecognizer.requestAuthorization { authStatus in
            guard authStatus == .authorized else {
                call.resolve(["started": false, "error": "请在 iPhone 设置中开启语音识别权限"])
                return
            }
            AVAudioSession.sharedInstance().requestRecordPermission { micOk in
                guard micOk else {
                    call.resolve(["started": false, "error": "请在 iPhone 设置中开启麦克风权限"])
                    return
                }
                DispatchQueue.main.async {
                    self.beginSpeechSession(lang: lang)
                    call.resolve(["started": true])
                }
            }
        }
    }

    private func beginSpeechSession(lang: String) {
        stopSpeechInternal()
        isSpeechRunning = true

        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playAndRecord, mode: .measurement, options: [.duckOthers, .defaultToSpeaker])
        try? session.setActive(true, options: .notifyOthersOnDeactivation)

        speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: lang))
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        speechRequest = req

        let inputNode = speechAudioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            self?.speechRequest?.append(buffer)
        }

        speechAudioEngine.prepare()
        do {
            try speechAudioEngine.start()
            notifyListeners("speechState", data: ["state": "listening"])
        } catch {
            notifyListeners("speechState", data: ["state": "error", "message": error.localizedDescription])
            return
        }

        speechTask = speechRecognizer?.recognitionTask(with: req) { [weak self] result, error in
            guard let self = self, self.isSpeechRunning else { return }
            if let res = result {
                let txt = res.bestTranscription.formattedString
                if !txt.isEmpty {
                    self.notifyListeners("speechResult", data: [
                        "text": txt,
                        "isFinal": res.isFinal
                    ])
                }
                if res.isFinal && self.isSpeechRunning {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        if self.isSpeechRunning { self.beginSpeechSession(lang: lang) }
                    }
                }
            } else if error != nil && self.isSpeechRunning {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                    if self.isSpeechRunning { self.beginSpeechSession(lang: lang) }
                }
            }
        }
    }

    private func stopSpeechInternal() {
        isSpeechRunning = false
        speechTask?.cancel()
        speechTask = nil
        speechRequest?.endAudio()
        speechRequest = nil
        if speechAudioEngine.isRunning {
            speechAudioEngine.stop()
            speechAudioEngine.inputNode.removeTap(onBus: 0)
        }
    }

    @objc func stopSpeechRecognition(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.stopSpeechInternal()
            self.notifyListeners("speechState", data: ["state": "stopped"])
            call.resolve()
        }
    }

    // ==================== 5. Apple 原生离线 TTS 合成 WAV（数字人有声录制） ====================

    @objc func synthesizeNativeTts(_ call: CAPPluginCall) {
        let text = (call.getString("text") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rate = call.getFloat("rate") ?? 1.0
        guard !text.isEmpty else {
            call.reject("播报文案不能为空")
            return
        }

        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: "zh-CN")
        utterance.rate = max(AVSpeechUtteranceMinimumSpeechRate,
                             min(AVSpeechUtteranceMaximumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * rate))

        let outUrl = FileManager.default.temporaryDirectory.appendingPathComponent("xg_tts_\(Int(Date().timeIntervalSince1970 * 1000)).wav")
        var audioFile: AVAudioFile?
        var resolved = false

        synthesizer.write(utterance) { buffer in
            guard let pcm = buffer as? AVAudioPCMBuffer else { return }
            if pcm.frameLength == 0 {
                if !resolved {
                    resolved = true
                    audioFile = nil
                    do {
                        let data = try Data(contentsOf: outUrl)
                        try? FileManager.default.removeItem(at: outUrl)
                        call.resolve([
                            "audioBase64": data.base64EncodedString(),
                            "mimeType": "audio/wav"
                        ])
                    } catch {
                        call.reject("读取离线语音失败: \(error.localizedDescription)")
                    }
                }
                return
            }
            do {
                if audioFile == nil {
                    let wavSettings: [String: Any] = [
                        AVFormatIDKey: kAudioFormatLinearPCM,
                        AVSampleRateKey: pcm.format.sampleRate,
                        AVNumberOfChannelsKey: pcm.format.channelCount,
                        AVLinearPCMBitDepthKey: 16,
                        AVLinearPCMIsFloatKey: false,
                        AVLinearPCMIsBigEndianKey: false
                    ]
                    audioFile = try AVAudioFile(
                        forWriting: outUrl,
                        settings: wavSettings,
                        commonFormat: pcm.format.commonFormat,
                        interleaved: pcm.format.isInterleaved
                    )
                }
                try audioFile?.write(from: pcm)
            } catch {
                if !resolved {
                    resolved = true
                    call.reject("写入语音缓冲失败: \(error.localizedDescription)")
                }
            }
        }
    }

    // ==================== 6. 一键直接保存视频到 iPhone 照片相册 ====================

    @objc func saveVideoToGallery(_ call: CAPPluginCall) {
        guard let b64 = call.getString("base64"), let data = Data(base64Encoded: b64) else {
            call.reject("视频数据无效")
            return
        }
        let filename = call.getString("filename") ?? "xinggong_\(Int(Date().timeIntervalSince1970)).mp4"
        let tempUrl = FileManager.default.temporaryDirectory.appendingPathComponent(filename)

        do {
            try data.write(to: tempUrl, options: .atomic)
        } catch {
            call.reject("写入临时视频失败: \(error.localizedDescription)")
            return
        }

        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else {
                try? FileManager.default.removeItem(at: tempUrl)
                call.reject("请在 iPhone 设置中允许「星宫提词器」添加照片权限")
                return
            }
            PHPhotoLibrary.shared().performChanges({
                PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: tempUrl)
            }) { success, error in
                try? FileManager.default.removeItem(at: tempUrl)
                if success {
                    call.resolve(["saved": true, "path": "iPhone 照片相册"])
                } else {
                    call.reject("存入相册失败: \(error?.localizedDescription ?? "未知错误")")
                }
            }
        }
    }

    @objc func setHardwareKeyControl(_ call: CAPPluginCall) {
        call.resolve(["enabled": call.getBool("enabled") ?? false])
    }
}
