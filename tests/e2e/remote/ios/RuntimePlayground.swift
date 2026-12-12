import Domport
import UIKit

final class RuntimePlaygroundController: UIViewController {
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 25, runtime: runtime)
    private lazy var remote = RemoteControl(host: host,runtime: runtime,kind: "native")

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        host.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host)
        let area = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            host.leadingAnchor.constraint(equalTo: area.leadingAnchor),
            host.trailingAnchor.constraint(equalTo: area.trailingAnchor),
            host.topAnchor.constraint(equalTo: area.topAnchor),
            host.bottomAnchor.constraint(equalTo: area.bottomAnchor)
        ])
        remote.listen()
    }
}
