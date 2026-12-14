@MainActor final class StartupController: UIViewController {
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        do {
            let (_, observed) = try measureViewport(view)
            try saveRecord(observed, name: "viewport")
            let done = UILabel(frame: view.bounds)
            done.text = "Measured"
            done.accessibilityIdentifier = "domport.bench.viewport"
            view.addSubview(done)
        } catch { return }
    }
}
