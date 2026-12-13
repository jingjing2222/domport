import Domport
import UIKit

// The controller is built only in the test project. It exchanges requests
// through the application's private container, never through page script.
@MainActor final class RemoteControl {
    typealias Object = [String: Any]
    private enum Failure: Error { case stale, invalid, hidden, activation, editing, configuration, missingItem, focus }
    private let host: DomportView
    private let runtime: DomportDocumentRuntime
    private let kind: String
    private var rows: [Object] = []
    private var stopped = false
    private var configured = false
    private var sequence = 0
    private var folder: URL { .documentsDirectory }

    init(host: DomportView,runtime: DomportDocumentRuntime,kind: String) {
        self.host = host
        self.runtime = runtime
        self.kind = kind
    }
    private var now: String { String(DispatchTime.now().uptimeNanoseconds) }
    private func event(_ type: String,_ fields: Object = [:]) {
        var row = fields
        row["type"] = type
        row["generation"] = host.generation
        row["revision"] = host.revision
        row["timeNs"] = now
        rows.append(row)
    }

    func listen() {
        let mount = host.onFirstMount
        let frame = host.onFirstContentPresented
        let tap = host.onTap
        let failure = host.onError
        let navigation = runtime.onNavigation
        host.onFirstMount = { [weak self] value in
            self?.event("mount",["clock":String(value.monotonicNs)])
            mount?(value)
        }
        host.onFirstContentPresented = { [weak self] value in
            guard let self else { return }
            self.event("present",["clock":String(value.monotonicNs),"views":self.host.creationCount])
            frame?(value)
        }
        host.onTap = { [weak self] value in
            self?.event("tap",["id":value.viewId])
            tap?(value)
        }
        host.onError = { [weak self] value in
            self?.event("error",["code":value.code])
            failure?(value)
        }
        runtime.onNavigation = { [weak self] value in
            self?.event("navigation",["kind":value.kind.rawValue,"request":value.request,
                                      "document":value.generation,"http":value.httpStatus])
            navigation?(value)
        }
        event("attached",["kind":kind])
        poll()
    }

    private func poll() {
        guard !stopped else { return }
        let input = folder.appendingPathComponent("command")
        guard let bytes = try? Data(contentsOf:input) else {
            DispatchQueue.main.asyncAfter(deadline:.now()+0.02) { [weak self] in self?.poll() }
            return
        }
        do {
            try FileManager.default.removeItem(at:input)
            guard let request = try JSONSerialization.jsonObject(with:bytes) as? Object,
                  let identifier = request["id"] as? Int else { throw Failure.invalid }
            sequence = identifier
            try command(request)
        } catch {
            // Never include an exception message, credential, or request body.
            respond(["error":(error as? Failure).map { String(describing:$0) } ?? "runtime"])
        }
    }

    private func respond(_ fields: Object = [:]) {
        var result = fields
        result["id"] = sequence
        result["kind"] = kind
        result["nativeClass"] = NSStringFromClass(type(of:host))
        result["generation"] = host.generation
        result["revision"] = host.revision
        result["created"] = host.creationCount
        result["width"] = host.bounds.width
        result["height"] = host.bounds.height
        result["timestamp"] = now
        result["events"] = rows
        do {
            let bytes = try JSONSerialization.data(withJSONObject:result)
            try bytes.write(to:folder.appendingPathComponent("response"),options:.atomic)
        } catch { fatalError("Remote evidence write failed") }
        DispatchQueue.main.async { [weak self] in self?.poll() }
    }

    func configure(_ request: Object) throws {
        guard !configured, let profile = request["profile"] as? String,
              profile.range(of:"^[a-z0-9]{1,64}$",options:.regularExpression) != nil,
              let scripting = request["scripting"] as? Bool else { throw Failure.configuration }
        let ca = (request["ca"] as? String).map { Data($0.utf8) }
        let directory = folder.appendingPathComponent("profiles").appendingPathComponent(profile).path
        try runtime.configureRemote(directory:directory,account:profile,testRootPEM:ca,scripting:scripting)
        configured = true
    }

    private func target(_ request: Object) throws -> (UInt64,UIView) {
        guard let generation = request["generation"] as? UInt64, generation == host.generation,
              let node = request["node"] as? UInt64, let view = host.mountedView(id:node) else {
            throw Failure.stale
        }
        return (node,view)
    }

    private func command(_ request: Object) throws {
        switch request["op"] as? String {
        case "hello": break
        case "open":
            if !configured { try configure(request) }
            guard let text = request["url"] as? String, let url = URL(string:text) else { throw Failure.invalid }
            try host.loadURL(url)
        case "back": try host.back()
        case "forward": try host.forward()
        case "retry": try host.retry()
        case "cancel": try host.cancel()
        case "inspect":
            guard let query = request["query"] as? Object else { throw Failure.invalid }
            let data = try JSONSerialization.data(withJSONObject:query)
            runtime.inspectRemote(data) { [weak self] reply in
                guard let self else { return }
                guard let reply, var page = try? JSONSerialization.jsonObject(with:reply) as? Object,
                      let generation = page["generation"] as? UInt64,
                      let revision = page["revision"] as? UInt64 else {
                    self.respond()
                    return
                }
                var result: Object = ["observedGeneration":generation, "observedRevision":revision]
                if generation == self.host.generation && revision == self.host.revision {
                    self.decorate(&page)
                    result["page"] = page
                }
                self.respond(result)
            }
            return
        case "reveal":
            let (_,view) = try target(request)
            var ancestor = view.superview
            while let current = ancestor, current !== host {
                if let scroll = current as? UIScrollView {
                    scroll.scrollRectToVisible(view.convert(view.bounds,to:scroll),animated:false)
                }
                ancestor = current.superview
            }
            host.layoutIfNeeded()
        case "activate":
            let (id,_) = try target(request)
            let items = host.accessibilityElements as? [NSObject] ?? []
            let key = "domport.node.\(id)"
            if let editor = host.nativeEditor(id:id) {
                guard items.contains(where:{ $0 === editor }) else { throw Failure.missingItem }
                guard editor.accessibilityActivate() else { throw Failure.focus }
            } else {
                guard let item = items.first(where:{ ($0 as? UIAccessibilityIdentification)?.accessibilityIdentifier == key }) else { throw Failure.missingItem }
                guard item.accessibilityActivate() else { throw Failure.activation }
            }
            event("activate",["id":id])
        case "edit":
            let (id,_) = try target(request)
            guard let value = request["value"] as? String,
                  let editor = host.nativeEditor(id:id) as? (UIView & UITextInput), editor.isFirstResponder else {
                throw Failure.editing
            }
            editor.selectedTextRange = editor.textRange(from:editor.beginningOfDocument,to:editor.endOfDocument)
            editor.insertText(value)
            guard let range = editor.textRange(from:editor.beginningOfDocument,to:editor.endOfDocument),
                  editor.text(in:range) == value else { throw Failure.editing }
            event("edit",["id":id])
        case "dispose": host.dispose(); stopped = true
        default: throw Failure.invalid
        }
        respond()
    }

    private func decorate(_ page: inout Object) {
        guard var nodes = page["nodes"] as? Object else { return }
        let window = host.window
        let viewport = host.convert(host.bounds,to:window)
        for name in Array(nodes.keys) {
            guard var node = nodes[name] as? Object, let id = node["id"] as? UInt64,
                  let view = host.mountedView(id:id) else { continue }
            let box = view.convert(view.bounds,to:window)
            var clipped = box.intersection(viewport)
            var visible = !view.isHidden && view.alpha > 0.01
            var current = view.superview
            while let parent = current {
                visible = visible && !parent.isHidden && parent.alpha > 0.01
                if parent.clipsToBounds { clipped = clipped.intersection(parent.convert(parent.bounds,to:window)) }
                current = parent.superview
            }
            let editor = host.nativeEditor(id:id)
            var data: Object = [
                "class":NSStringFromClass(type(of:view)),"handle":String(describing:ObjectIdentifier(view)),
                "attached":view.window != nil,"focused":(editor ?? view).isFirstResponder,
                "x":box.minX,"y":box.minY,"w":box.width,"h":box.height,
                "visible":visible && !clipped.isEmpty,"cx":box.midX,"cy":box.midY
            ]
            if let label = view as? UILabel { data["text"] = String((label.text ?? "").prefix(384)) }
            if let button = view as? UIButton { data["text"] = button.title(for:.normal) ?? "" }
            if name == "#root #note", let field = editor as? UITextField { data["text"] = field.text ?? "" }
            node["native"] = data
            nodes[name] = node
        }
        page["nodes"] = nodes
        let elements = host.accessibilityElements as? [NSObject] ?? []
        page["accessibility"] = elements.prefix(256).map { item -> Object in
            let traits = item.accessibilityTraits
            return ["role":traits.rawValue,"clickable":traits.contains(.button) || traits.contains(.link),
                    "enabled":!traits.contains(.notEnabled),"editable":item is UITextInput,
                    "named":!(item.accessibilityLabel ?? "").isEmpty]
        }
        var count = 0, browsers = 0
        func visit(_ view: UIView) {
            count += 1
            if NSStringFromClass(type(of:view)).hasSuffix("WebView") { browsers += 1 }
            for child in view.subviews { visit(child) }
        }
        visit(host)
        page["viewCount"] = count
        page["webViews"] = browsers
    }
}
