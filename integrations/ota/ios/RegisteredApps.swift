import UIKit
#if canImport(Domport)
import Domport
#endif

/// Wrap the RN view's existing services with one native-owned registration.
/// The resolver and diagnostics never cross the RN or document JS boundary.
@MainActor public final class RegisteredApps: NSObject, DomportServices {
    private final class Binding {
        let runtime: DomportDocumentRuntime
        var registered = false
        init(_ runtime: DomportDocumentRuntime) { self.runtime = runtime }
    }
    private let services: any DomportServices
    private let app: String
    private let channel: String
    private let config: () throws -> Data
    private let observer: DomportLaunchObserver?
    private let confirmedCrash: (() throws -> String?)?
    private var hosts: [ObjectIdentifier: Binding] = [:]
    public var didPresent: ((DomportView, DomportDocumentRuntime, HostEvent) -> Void)?

    public init(_ services: any DomportServices, app: String, channel: String,
                observer: DomportLaunchObserver? = nil, confirmedCrash: (() throws -> String?)? = nil,
                config: @escaping () throws -> Data) {
        self.services = services
        self.app = app
        self.channel = channel
        self.observer = observer
        self.confirmedCrash = confirmedCrash
        self.config = config
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(background),
            name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    public func runtime() -> any DomportRuntime { services.runtime() }
    public func attached(_ host: DomportView, runtime: any DomportRuntime) {
        services.attached(host, runtime: runtime)
        if let runtime = runtime as? DomportDocumentRuntime {
            hosts[ObjectIdentifier(host)] = Binding(runtime)
        }
    }

    public func open(_ host: any DocumentHost, appId: String, channel requested: String?) throws {
        guard let view = host as? DomportView, let binding = hosts[ObjectIdentifier(view)],
              appId == app, requested == nil || requested == channel else {
            throw HostFailure(generation: 0, code: "domport.app.denied")
        }
        if !binding.registered {
            let data = try config()
            guard let body = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  body["app"] as? String == app, body["channel"] as? String == channel else {
                throw HostFailure(generation: view.generation, code: "domport.app.config")
            }
            let crash = try confirmedCrash?()
            if let observer { try binding.runtime.observeStartup(observer) }
            try binding.runtime.registerApp(configJSON: data)
            if let crash { try binding.runtime.confirmStartupCrash(appId: app, ticket: crash) }
            binding.registered = true
        }
        try view.open(app)
    }

    @objc private func background() {
        for binding in hosts.values where binding.registered { binding.runtime.documentDidEnterBackground() }
    }
    public func lifecycle(_ host: DomportView, type: String, event: HostEvent, code: String?) {
        services.lifecycle(host, type: type, event: event, code: code)
        if type == "presented", let binding = hosts[ObjectIdentifier(host)], binding.registered {
            didPresent?(host, binding.runtime, event)
        }
    }
    public func disposed(_ host: DomportView) {
        hosts.removeValue(forKey: ObjectIdentifier(host))
        services.disposed(host)
    }
}
