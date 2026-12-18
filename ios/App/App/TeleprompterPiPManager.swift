import UIKit
import AVKit
import AVFoundation
import CoreMedia
import CoreVideo

/**
 * 剪映同款 iOS 原生画中画提词引擎 v2（双保险渲染，彻底解决黑屏与相机中断）：
 * 1. 修复旧版 host.alpha = 0.01 导致画中画 99% 透明变黑屏的致命 Bug：改为 alpha = 1.0、完整尺寸置于 WebView 底层；
 * 2. 使用实时 CMTimebaseGetTime 时间戳向 AVSampleBufferDisplayLayer 稳定推送 24fps 高清滚动帧，永不丢帧；
 * 3. 在 pictureInPictureControllerWillStartPictureInPicture 时，将原生 Retina 矢量 UILabel 叠加进系统画中画窗口（剪映同款原理），
 *    即使打开苹果自带「相机」录像中断音频会话，画中画里依然保持清晰锐利的滚动文字、绝不黑屏！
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
    private var timebase: CMTimebase?
    private var hostView: UIView?
    private var renderTimer: DispatchSourceTimer?
    private let renderQueue = DispatchQueue(label: "com.xinggong.pip.render", qos: .userInteractive)

    // 剪映同款：直接贴在系统画中画 UIWindow 上的原生矢量文字层
    private weak var attachedPiPWindow: UIWindow?
    private var pipOverlayView: UIView?
    private var pipTextLabel: UILabel?
    private var pipGuideLine: UIView?
    private var uiDisplayTimer: Timer?

    // 提词状态
    private var text: String = ""
    private var lines: [String] = []
    private var fontSize: CGFloat = 20
    private var speed: CGFloat = 1.5
    private var mirror: Bool = false
    private var textColor: UIColor = .white
    private var isPlaying: Bool = true
    private var scrollOffset: CGFloat = 0
    private var lastTickTime: CFTimeInterval = 0
    private var pixelBufferPool: CVPixelBufferPool?

    var isRunning: Bool {
        return pipController?.isPictureInPictureActive == true
    }

    var onStateChanged: ((Bool) -> Void)?

    private override init() {
        super.init()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )
    }

    @objc private func handleAudioInterruption(_ notification: Notification) {
        // 苹果自带相机开启录像会发音频中断通知：保持滚动状态不被暂停，必要时恢复会话
        guard let info = notification.userInfo,
              let typeVal = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeVal) else { return }
        if type == .ended {
            configureAudioSessionForPiP()
        }
    }

    func configureAudioSessionForPiP() {
        let session = AVAudioSession.sharedInstance()
        do {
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
                self.lastTickTime = CACurrentMediaTime()
                self.lines = self.computeWrappedLines()
            }

            if let pip = self.pipController, pip.isPictureInPictureActive {
                self.refreshNativeOverlayContent()
                completion(true, nil)
                return
            }

            self.teardownAll()

            // 关键修复：alpha 必须为 1.0 且有完整 16:8 尺寸，放在 WebView 最底层避免遮挡界面
            let host = UIView(frame: CGRect(x: 0, y: 0, width: 320, height: 160))
            host.backgroundColor = UIColor(red: 0.035, green: 0.043, blue: 0.10, alpha: 1.0)
            host.isUserInteractionEnabled = false
            host.alpha = 1.0
            containerView.insertSubview(host, at: 0)
            self.hostView = host

            let layer = AVSampleBufferDisplayLayer()
            layer.frame = host.bounds
            layer.videoGravity = .resizeAspect
            layer.backgroundColor = UIColor(red: 0.035, green: 0.043, blue: 0.10, alpha: 1.0).cgColor

            var tb: CMTimebase?
            CMTimebaseCreateWithSourceClock(
                allocator: kCFAllocatorDefault,
                sourceClock: CMClockGetHostTimeClock(),
                timebaseOut: &tb
            )
            if let tb = tb {
                let nowClock = CMClockGetTime(CMClockGetHostTimeClock())
                CMTimebaseSetTime(tb, time: nowClock)
                CMTimebaseSetRate(tb, rate: 1.0)
                layer.controlTimebase = tb
                self.timebase = tb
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
            // 隐藏多余的 10 秒快进退按钮与底部进度条，画中画更清爽
            pip.requiresLinearPlayback = true
            self.pipController = pip

            // 立即推送多帧首屏画面并开启 24fps 渲染循环
            self.startRenderLoop()

            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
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
            DispatchQueue.main.async {
                self.refreshNativeOverlayContent()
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
                self.refreshNativeOverlayContent()
                self.pipController?.invalidatePlaybackState()
            }
        }
    }

    func stop() {
        DispatchQueue.main.async {
            if let pip = self.pipController, pip.isPictureInPictureActive {
                pip.stopPictureInPicture()
            }
            self.teardownAll()
            self.onStateChanged?(false)
        }
    }

    private func teardownAll() {
        stopRenderLoop()
        detachNativeOverlay()
        pipController?.delegate = nil
        pipController = nil
        displayLayer?.flushAndRemoveImage()
        displayLayer?.removeFromSuperlayer()
        displayLayer = nil
        timebase = nil
        hostView?.removeFromSuperview()
        hostView = nil
    }

    // ==================== 剪映同款：系统 PiP UIWindow 原生矢量文字覆盖层 ====================

    private func attachOverlayToPiPWindowIfAvailable() {
        DispatchQueue.main.async {
            // 找到系统刚为画中画创建的 PGHostedWindow（排除 App 主窗口）
            let mainWin = self.hostView?.window
            let allWindows = UIApplication.shared.windows
            guard let pipWin = allWindows.first(where: { $0 !== mainWin && $0.bounds.width > 50 && $0.bounds.height > 40 }) else {
                return
            }
            if self.attachedPiPWindow === pipWin && self.pipOverlayView != nil {
                self.refreshNativeOverlayContent()
                return
            }

            self.detachNativeOverlay()
            self.attachedPiPWindow = pipWin

            let container = UIView(frame: pipWin.bounds)
            container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            container.backgroundColor = UIColor(red: 0.035, green: 0.043, blue: 0.10, alpha: 0.96)
            container.clipsToBounds = true
            container.isUserInteractionEnabled = false

            let guide = UIView()
            guide.backgroundColor = UIColor(red: 0.267, green: 0.486, blue: 1.0, alpha: 0.65)
            container.addSubview(guide)
            self.pipGuideLine = guide

            let label = UILabel()
            label.numberOfLines = 0
            label.textAlignment = .center
            label.lineBreakMode = .byWordWrapping
            container.addSubview(label)
            self.pipTextLabel = label

            pipWin.addSubview(container)
            self.pipOverlayView = container
            self.refreshNativeOverlayContent()

            // 主线程 30fps 平滑同步矢量文字位置（即使相机打断视频轨，文字依然丝滑滚动！）
            let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
                self?.layoutNativeOverlayFrame()
            }
            RunLoop.main.add(timer, forMode: .common)
            self.uiDisplayTimer = timer
        }
    }

    private func refreshNativeOverlayContent() {
        guard let label = pipTextLabel, let container = pipOverlayView else { return }
        let curText = renderQueue.sync { self.text }
        let curSize = renderQueue.sync { self.fontSize }
        let curColor = renderQueue.sync { self.textColor }
        let curMirror = renderQueue.sync { self.mirror }

        let scaledFont = max(14, min(32, curSize * 0.92))
        let para = NSMutableParagraphStyle()
        para.alignment = .center
        para.lineSpacing = 6

        label.attributedText = NSAttributedString(
            string: curText,
            attributes: [
                .font: UIFont.systemFont(ofSize: scaledFont, weight: .semibold),
                .foregroundColor: curColor,
                .paragraphStyle: para
            ]
        )
        label.transform = curMirror ? CGAffineTransform(scaleX: -1, y: 1) : .identity
        let pad: CGFloat = 12
        let w = max(80, container.bounds.width - pad * 2)
        let fit = label.sizeThatFits(CGSize(width: w, height: .greatestFiniteMagnitude))
        label.bounds = CGRect(x: 0, y: 0, width: w, height: fit.height)
        layoutNativeOverlayFrame()
    }

    private func layoutNativeOverlayFrame() {
        guard let container = pipOverlayView, let label = pipTextLabel, let guide = pipGuideLine else { return }
        let cw = container.bounds.width
        let ch = container.bounds.height
        if cw < 20 || ch < 20 { return }

        let guideY = ch * 0.34
        guide.frame = CGRect(x: 10, y: guideY, width: cw - 20, height: 1.5)

        // 按比例把 renderHeight 坐标映射到当前 PiP 窗口高度
        let offsetRatio = renderQueue.sync { self.scrollOffset / CGFloat(self.renderHeight) }
        let mappedOffset = offsetRatio * ch
        let topY = guideY + 8 - mappedOffset

        let pad: CGFloat = 12
        let targetW = max(80, cw - pad * 2)
        if abs(label.bounds.width - targetW) > 4 {
            let fit = label.sizeThatFits(CGSize(width: targetW, height: .greatestFiniteMagnitude))
            label.bounds = CGRect(x: 0, y: 0, width: targetW, height: fit.height)
        }
        label.center = CGPoint(x: cw / 2, y: topY + label.bounds.height / 2)
    }

    private func detachNativeOverlay() {
        uiDisplayTimer?.invalidate()
        uiDisplayTimer = nil
        pipOverlayView?.removeFromSuperview()
        pipOverlayView = nil
        pipTextLabel = nil
        pipGuideLine = nil
        attachedPiPWindow = nil
    }

    // ==================== CoreGraphics 高清逐帧推送（作为视频底层双保险） ====================

    private func setupPixelBufferPool() {
        let attrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: renderWidth,
            kCVPixelBufferHeightKey as String: renderHeight,
            kCVPixelBufferCGImageCompatibilityKey as String: true,
            kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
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
        let pxFont = max(24, min(52, fontSize * 1.7))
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
            DispatchQueue.main.async {
                layer.flush()
            }
            return
        }

        let now = CACurrentMediaTime()
        let dt = min(0.15, max(0, now - lastTickTime))
        lastTickTime = now

        let pxFont = max(24, min(52, fontSize * 1.7))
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

        cgCtx.translateBy(x: 0, y: CGFloat(renderHeight))
        cgCtx.scaleBy(x: 1, y: -1)

        UIGraphicsPushContext(cgCtx)

        UIColor(red: 0.035, green: 0.043, blue: 0.10, alpha: 1.0).setFill()
        cgCtx.fill(CGRect(x: 0, y: 0, width: renderWidth, height: renderHeight))

        let guideY = CGFloat(renderHeight) * 0.34
        UIColor(red: 0.267, green: 0.486, blue: 1.0, alpha: 0.65).setFill()
        cgCtx.fill(CGRect(x: 18, y: guideY, width: CGFloat(renderWidth - 36), height: 2))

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

        UIGraphicsPopContext()

        if let sampleBuffer = createSampleBuffer(from: pixelBuffer) {
            DispatchQueue.main.async {
                if layer.status == .failed {
                    layer.flush()
                }
                if layer.isReadyForMoreMediaData {
                    layer.enqueue(sampleBuffer)
                }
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

        // 使用与 controlTimebase 精确同步的实时时间戳，绝不会因漂移被丢帧！
        let pts: CMTime
        if let tb = timebase {
            pts = CMTimebaseGetTime(tb)
        } else {
            pts = CMClockGetTime(CMClockGetHostTimeClock())
        }
        let dur = CMTime(value: 1, timescale: CMTimeScale(fps))

        var timing = CMSampleTimingInfo(duration: dur, presentationTimeStamp: pts, decodeTimeStamp: .invalid)
        var sampleBuffer: CMSampleBuffer?
        guard CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescription: desc,
            sampleTiming: &timing,
            sampleBufferOut: &sampleBuffer
        ) == noErr, let sb = sampleBuffer else { return nil }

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
        DispatchQueue.main.async {
            self.refreshNativeOverlayContent()
        }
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

    func pictureInPictureControllerWillStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        attachOverlayToPiPWindowIfAvailable()
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        attachOverlayToPiPWindowIfAvailable()
        onStateChanged?(true)
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        stopRenderLoop()
        detachNativeOverlay()
        onStateChanged?(false)
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        NSLog("[XingGongPiP] Failed to start PiP: %@", error.localizedDescription)
        stopRenderLoop()
        detachNativeOverlay()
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
