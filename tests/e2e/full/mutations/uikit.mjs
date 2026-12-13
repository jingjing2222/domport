// These faults require the real UIKit hierarchy. A macOS SwiftPM test
// cannot exercise the iOS-only code guarded by canImport(UIKit).
export const suites = {
  paint: {
    group: 'native', format: 'swift', uikit: true,
    command: ['node', 'tests/e2e/full/mutations/uikit-test.mjs', 'PaintOrderTests']
  }
}

export const cases = [
  { id: "pin-flow-first", suite: 'paint', path: 'platforms/ios/Host/DomportView.swift',
    test: 'movedPinsPrecedeOverlappingFlowContent',
    defect: "Search ordinary flow siblings before the layer of sticky pins.",
    from: "for raised in [true, false] {",
    to: "for raised in [false, true] {" },
  { id: "pin-back-first", suite: 'paint', path: 'platforms/ios/Host/DomportView.swift',
    test: 'movedPinsPrecedeOverlappingFlowContent',
    defect: "Resolve ties in insertion order instead of reverse paint order.",
    from: "let children = parent.subviews.reversed()",
    to: "let children = parent.subviews" },
  { id: "pin-hidden", suite: 'paint', path: 'platforms/ios/Host/DomportView.swift',
    test: 'movedPinsPrecedeOverlappingFlowContent',
    defect: "Route hits to hidden native views.",
    from: "guard !isHidden, isUserInteractionEnabled, alpha > 0.01 else { return nil }",
    to: "guard isUserInteractionEnabled, alpha > 0.01 else { return nil }" },
  { id: "pin-disabled", suite: 'paint', path: 'platforms/ios/Host/DomportView.swift',
    test: 'movedPinsPrecedeOverlappingFlowContent',
    defect: "Let a disabled subview take input from its siblings.",
    from: "guard !isHidden, isUserInteractionEnabled, alpha > 0.01 else { return nil }",
    to: "guard !isHidden, alpha > 0.01 else { return nil }" },
  { id: "pin-transparent", suite: 'paint', path: 'platforms/ios/Host/DomportView.swift',
    test: 'pinRespectsEveryClippedAxisAndAncestorVisibility',
    defect: "Treat a transparent ancestor as touchable.",
    from: "guard !isHidden, isUserInteractionEnabled, alpha > 0.01 else { return nil }",
    to: "guard !isHidden, isUserInteractionEnabled else { return nil }" },
  { id: "pin-clip-right", suite: 'paint', path: 'platforms/ios/Host/DomportView.swift',
    test: 'pinRespectsEveryClippedAxisAndAncestorVisibility',
    defect: "Include the first clipped pixel at the right edge.",
    from: "point.x >= bounds.maxX",
    to: "point.x > bounds.maxX" },
  { id: "pin-clip-bottom", suite: 'paint', path: 'platforms/ios/Host/DomportView.swift',
    test: 'pinRespectsEveryClippedAxisAndAncestorVisibility',
    defect: "Include the first clipped pixel below the bottom edge.",
    from: "point.y >= bounds.maxY",
    to: "point.y > bounds.maxY" },
  { id: "pin-transform", suite: 'paint', path: 'platforms/ios/Host/DomportView.swift',
    test: 'transformedPinReceivesThePointInItsOwnCoordinates',
    defect: "Ignore the transform when mapping a point to its child.",
    from: "child.convert(point, from: parent)",
    to: "CGPoint(x: point.x - child.center.x + child.bounds.midX, y: point.y - child.center.y + child.bounds.midY)" }
]
