import UIKit
import AVKit
import AVFoundation
import CoreMedia
import CoreVideo

/**
 * 剪映同款 iOS 原生画中画提词引擎：
 * 基于 AVPictureInPictureController + AVSampleBufferDisplayLayer + CoreGraphics 实时渲染
 * - 纯无声视频流 + AVAudioSession(.ambient, .mixWithOthers)，不抢占苹果相机麦克风与录音会话
 * - 后台 DispatchSourceTimer 持续 24fps 推送滚动帧，切到桌面、抖音、快手、苹果相机均保持清晰流畅
 * - 支持系统画中画自带「播放/暂停」和「快退/快进」按钮直接控制台词滚动
 */
final class TeleprompterPiPManager: NSObject,
                                    AVPictureInPictureControllerDelegate,
                                    AVPictureInPictureSampleBufferPlaybackDelegate {

    static let shared = TeleprompterPiPManager()

    private let renderWidth = 640
    private let renderHeight = 320
    private let fps: Double = 24.0

    private var pipController: AVPictureInPictureController?
    private var displayLayer: AVSampleBufferDisplayLayer?
    private var hostView: UIView?
    private var renderTimer: DispatchSourceTimer?
    private let renderQueue = DispatchQueue(label: "com.xinggong.pip.render", qos: .userInteractive)

    // 提词状态（线程安全通过 renderQueue 同步）
    private var text: String = ""
    private var lines: [String] = []
    private var fontSize: CGFloat = 20
    private var speed: CGFloat = 1.5
    private var mirror: Bool = false
    private var textColor: UIColor = .white
    private var isPlaying: Bool = true
    private var scrollOffset: CGFloat = 0
    private var lastTickTime: CFTimeInterval = 0
    private var frameCount: Int64 = 0
    private var pixelBufferPool: CVPixelBufferPool?

    var isRunning: Bool {
        return pipController?.isPictureInPictureActive == true
    }

    var onStateChanged: ((Bool) -> Void)?

    private override init() {
        super.init()
    }

    func configureAudioSessionForPiP() {
        let session = AVAudioSession.sharedInstance()
        do {
            // 使用 playback + mixWithOthers 让 iOS 允许启动原生画中画，同时绝不打断其他 App/相机录音
            try session.setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
            try session.setActive(true, options: [])
        } catch {
            NSLog("[XingGongPiP] AVAudioSession config error: %@", error.localizedDescription)
        }
    }

    func start(
        in containerView: UIView,
        text: String,
        fontSize: CGFloat,
        speed: CGFloat,
        mirror: Bool,
        textColorHex: String,
        completion: @escaping (Bool, String?) -> Void
    ) {
        guard #available(iOS 15.0, *) else {
            completion(false, "系统原生画中画提词需要 iOS 15.0 或更高版本")
            return
        }
        guard AVPictureInPictureController.isPictureInPictureSupported() else {
            completion(false, "当前设备不支持系统画中画")
            return
        }

        DispatchQueue.main.async {
            self.configureAudioSessionForPiP()

            self.renderQueue.sync {
                self.text = text.isEmpty ? "请先在星宫提词器中选择台词" : text
                self.fontSize = max(12, min(36, fontSize))
                self.speed = max(0.3, min(5.0, speed))
                self.mirror = mirror
                self.textColor = Self.colorFromHex(textColorHex) ?? .white
                self.scrollOffset = 0
                self.isPlaying = true
                self.frameCount = 0
                self.lastTickTime = CACurrentMediaTime()
                self.lines = self.computeWrappedLines()
            }

            // 如果画中画已经开着，直接热更新文本即可
            if let pip = self.pipController, pip.isPictureInPictureActive {
                self.pushOneFrame()
                completion(true, nil)
                return
            }

            self.teardownLayerOnly()

            let host = UIView(frame: CGRect(x: 0, y: 0, width: 2, height: 1))
            host.backgroundColor = .clear
            host.isUserInteractionEnabled = false
            host.alpha = 0.01
            containerView.addSubview(host)
            self.hostView = host

            let layer = AVSampleBufferDisplayLayer()
            layer.frame = CGRect(x: 0, y: 0, width: self.renderWidth, height: self.renderHeight)
            layer.videoGravity = .resizeAspectFill
            var timebase: CMTimebase?
            CMTimebaseCreateWithSourceClock(
                allocator: kCFAllocatorDefault,
                sourceClock: CMClockGetHostTimeClock(),
                timebaseOut: &timebase
            )
            if let tb = timebase {
                CMTimebaseSetTime(tb, time: .zero)
                CMTimebaseSetRate(tb, rate: 1.0)
                layer.controlTimebase = tb
            }
            host.layer.addSublayer(layer)
            self.displayLayer = layer

            self.setupPixelBufferPool()

            let source = AVPictureInPictureController.ContentSource(
                sampleBufferDisplayLayer: layer,
                playbackDelegate: self
            )
            let pip = AVPictureInPictureController(contentSource: source)
            pip.delegate = self
            pip.canStartPictureInPictureAutomaticallyFromInline = true
            pip.requiresLinearPlayback = false
            self.pipController = pip

            // 先渲染并入队几帧，确保 layer 已就绪再触发 startPictureInPicture
            self.startRenderLoop()

            DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) {
                pip.invalidatePlaybackState()
                pip.startPictureInPicture()
                completion(true, nil)
            }
        }
    }

    func update(text: String?, fontSize: CGFloat?, speed: CGFloat?, mirror: Bool?, textColorHex: String?) {
        renderQueue.async {
            var needRewrap = false
            if let t = text {
                self.text = t.isEmpty ? "请先选择台词" : t
                needRewrap = true
            }
            if let fs = fontSize {
                self.fontSize = max(12, min(36, fs))
                needRewrap = true
            }
            if let sp = speed {
                self.speed = max(0.3, min(5.0, sp))
            }
            if let m = mirror {
                self.mirror = m
            }
            if let hex = textColorHex, let col = Self.colorFromHex(hex) {
                self.textColor = col
            }
            if needRewrap {
                self.lines = self.computeWrappedLines()
            }
        }
    }

    func control(action: String) {
        renderQueue.async {
            switch action {
            case "play":
                self.isPlaying = true
                self.lastTickTime = CACurrentMediaTime()
            case "pause":
                self.isPlaying = false
            case "toggle":
                self.isPlaying.toggle()
                if self.isPlaying { self.lastTickTime = CACurrentMediaTime() }
            case "faster":
                self.speed = min(5.0, self.speed + 0.2)
            case "slower":
                self.speed = max(0.3, self.speed - 0.2)
            case "fontUp":
                self.fontSize = min(36, self.fontSize + 2)
                self.lines = self.computeWrappedLines()
            case "fontDown":
                self.fontSize = max(12, self.fontSize - 2)
                self.lines = self.computeWrappedLines()
            case "prev":
                self.scrollOffset = max(0, self.scrollOffset - 120)
            case "next":
                self.scrollOffset += 120
            case "reset":
                self.scrollOffset = 0
            case "mirror":
                self.mirror.toggle()
            default:
                break
            }
            DispatchQueue.main.async {
                self.pipController?.invalidatePlaybackState()
            }
        }
    }

    func stop() {
        DispatchQueue.main.async {
            if let pip = self.pipController, pip.isPictureInPictureActive {
                pip.stopPictureInPicture()
            }
            self.stopRenderLoop()
            self.teardownLayerOnly()
            self.onStateChanged?(false)
        }
    }

    private func teardownLayerOnly() {
        stopRenderLoop()
        pipController?.delegate = nil
        pipController = nil
        displayLayer?.flushAndRemoveImage()
        displayLayer?.removeFromSuperlayer()
        displayLayer = nil
        hostView?.removeFromSuperview()
        hostView = nil
    }

    // ==================== CoreGraphics 高清逐帧渲染 ====================

    private func setupPixelBufferPool() {
        let attrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: renderWidth,
            kCVPixelBufferHeightKey as String: renderHeight,
            kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any]
        ]
        var pool: CVPixelBufferPool?
        CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attrs as CFDictionary, &pool)
        self.pixelBufferPool = pool
    }

    private func startRenderLoop() {
        stopRenderLoop()
        let timer = DispatchSource.makeTimerSource(queue: renderQueue)
        timer.schedule(deadline: .now(), repeating: 1.0 / fps)
        timer.setEventHandler { [weak self] in
            self?.pushOneFrame()
        }
        renderTimer = timer
        timer.resume()
    }

    private func stopRenderLoop() {
        renderTimer?.cancel()
        renderTimer = nil
    }

    private func computeWrappedLines() -> [String] {
        let pxFont = max(22, min(50, fontSize * 1.65))
        let font = UIFont.systemFont(ofSize: pxFont, weight: .semibold)
        let maxW = CGFloat(renderWidth - 52)
        var result: [String] = []

        for para in text.components(separatedBy: "\n") {
            if para.isEmpty {
                result.append("")
                continue
            }
            var cur = ""
            for ch in para {
                let candidate = cur + String(ch)
                let size = (candidate as NSString).size(withAttributes: [.font: font])
                if size.width > maxW && !cur.isEmpty {
                    result.append(cur)
                    cur = String(ch)
                } else {
                    cur = candidate
                }
            }
            if !cur.isEmpty { result.append(cur) }
        }
        return result.isEmpty ? ["请先选择台词"] : result
    }

    private func pushOneFrame() {
        guard let layer = displayLayer, let pool = pixelBufferPool else { return }

        if layer.status == .failed {
            layer.flush()
        }

        let now = CACurrentMediaTime()
        let dt = min(0.15, max(0, now - lastTickTime))
        lastTickTime = now

        let pxFont = max(22, min(50, fontSize * 1.65))
        let lineH = pxFont * 1.48

        if isPlaying {
            scrollOffset += CGFloat(dt) * speed * 48.0
            let maxScroll = max(0, CGFloat(lines.count) * lineH + CGFloat(renderHeight) * 0.45)
            if maxScroll > 0 && scrollOffset > maxScroll {
                scrollOffset = 0
            }
        }

        var pbOut: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &pbOut) == kCVReturnSuccess,
              let pixelBuffer = pbOut else { return }

        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }

        guard let baseAddr = CVPixelBufferGetBaseAddress(pixelBuffer) else { return }
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue

        guard let cgCtx = CGContext(
            data: baseAddr,
            width: renderWidth,
            height: renderHeight,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else { return }

        // 翻转坐标系使 UIKit/NSString 绘制正向朝上
        cgCtx.translateBy(x: 0, y: CGFloat(renderHeight))
        cgCtx.scaleBy(x: 1, y: -1)

        UIGraphicsPushContext(cgCtx)

        // 1. 深色演播室背景
        UIColor(red: 0.035, green: 0.043, blue: 0.10, alpha: 1.0).setFill()
        cgCtx.fill(CGRect(x: 0, y: 0, width: renderWidth, height: renderHeight))

        // 2. 蓝紫阅读参考线
        let guideY = CGFloat(renderHeight) * 0.34
        UIColor(red: 0.267, green: 0.486, blue: 1.0, alpha: 0.62).setFill()
        cgCtx.fill(CGRect(x: 18, y: guideY, width: CGFloat(renderWidth - 36), height: 2))

        // 3. 居中滚词绘制
        cgCtx.saveGState()
        if mirror {
            cgCtx.translateBy(x: CGFloat(renderWidth), y: 0)
            cgCtx.scaleBy(x: -1, y: 1)
        }

        let font = UIFont.systemFont(ofSize: pxFont, weight: .semibold)
        let paraStyle = NSMutableParagraphStyle()
        paraStyle.alignment = .center

        let startY = guideY + 10 - scrollOffset
        for (idx, line) in lines.enumerated() {
            let y = startY + CGFloat(idx) * lineH
            if y < -lineH || y > CGFloat(renderHeight) + lineH { continue }
            let dist = abs(y - guideY)
            let alpha: CGFloat = dist < lineH * 0.9 ? 1.0 : 0.68
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: textColor.withAlphaComponent(alpha),
                .paragraphStyle: paraStyle
            ]
            let rect = CGRect(x: 20, y: y, width: CGFloat(renderWidth - 40), height: lineH + 6)
            (line as NSString).draw(in: rect, withAttributes: attrs)
        }
        cgCtx.restoreGState()

        // 4. 暂停状态小角标
        if !isPlaying {
            let pillAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 16, weight: .bold),
                .foregroundColor: UIColor(red: 0.38, green: 0.65, blue: 0.98, alpha: 0.9)
            ]
            ("⏸ 已暂停" as NSString).draw(at: CGPoint(x: 18, y: 10), withAttributes: pillAttrs)
        }

        UIGraphicsPopContext()

        if let sampleBuffer = createSampleBuffer(from: pixelBuffer) {
            if layer.isReadyForMoreMediaData {
                layer.enqueue(sampleBuffer)
            }
        }
    }

    private func createSampleBuffer(from pixelBuffer: CVPixelBuffer) -> CMSampleBuffer? {
        var formatDesc: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescriptionOut: &formatDesc
        ) == noErr, let desc = formatDesc else { return nil }

        let pts = CMTime(value: frameCount, timescale: CMTimeScale(fps))
        let dur = CMTime(value: 1, timescale: CMTimeScale(fps))
        frameCount += 1

        var timing = CMSampleTimingInfo(duration: dur, presentationTimeStamp: pts, decodeTimeStamp: .invalid)
        var sampleBuffer: CMSampleBuffer?
        guard CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescription: desc,
            sampleTiming: &timing,
            sampleBufferOut: &sampleBuffer
        ) == noErr, let sb = sampleBuffer else { return nil }

        // 标记立即显示，无缓冲延迟
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: true) {
            let dict = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(
                dict,
                Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
            )
        }
        return sb
    }

    // ==================== AVPictureInPictureSampleBufferPlaybackDelegate ====================

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, setPlaying playing: Bool) {
        renderQueue.async {
            self.isPlaying = playing
            if playing { self.lastTickTime = CACurrentMediaTime() }
        }
        pictureInPictureController.invalidatePlaybackState()
    }

    func pictureInPictureControllerTimeRangeForPlayback(_ pictureInPictureController: AVPictureInPictureController) -> CMTimeRange {
        return CMTimeRange(start: .zero, duration: CMTime(seconds: 3600, preferredTimescale: 600))
    }

    func pictureInPictureControllerIsPlaybackPaused(_ pictureInPictureController: AVPictureInPictureController) -> Bool {
        return !isPlaying
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, didTransitionToRenderSize newRenderSize: CMVideoDimensions) {
        // 系统调整画中画尺寸时自动保持清晰
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, skipByInterval skipInterval: CMTime, completion completionHandler: @escaping () -> Void) {
        let sec = CMTimeGetSeconds(skipInterval)
        renderQueue.async {
            if sec < 0 {
                self.scrollOffset = max(0, self.scrollOffset - 130)
            } else {
                self.scrollOffset += 130
            }
            DispatchQueue.main.async {
                completionHandler()
            }
        }
    }

    // ==================== AVPictureInPictureControllerDelegate ====================

    func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        onStateChanged?(true)
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        stopRenderLoop()
        onStateChanged?(false)
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        NSLog("[XingGongPiP] Failed to start PiP: %@", error.localizedDescription)
        stopRenderLoop()
        onStateChanged?(false)
    }

    private static func colorFromHex(_ hex: String) -> UIColor? {
        var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let val = UInt64(s, radix: 16) else { return nil }
        return UIColor(
            red: CGFloat((val & 0xFF0000) >> 16) / 255.0,
            green: CGFloat((val & 0x00FF00) >> 8) / 255.0,
            blue: CGFloat(val & 0x0000FF) / 255.0,
            alpha: 1.0
        )
    }
}
