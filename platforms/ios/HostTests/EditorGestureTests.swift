#if canImport(UIKit)
import Testing
import UIKit
@testable import Domport

@MainActor struct EditorGestureTests {
    @Test func onlySharesAnEditorRecognizerOnTheHitPath() {
        let field = UITextField()
        let area = UITextView()
        let content = UIView()
        let hit = UIView()
        let sibling = UIView()
        field.addSubview(content)
        content.addSubview(hit)
        field.addSubview(sibling)
        let peer = UIGestureRecognizer(target: nil, action: nil)
        #expect(!allowsEditorTap(with: peer, input: field, hit: hit))
        field.addGestureRecognizer(peer)
        #expect(allowsEditorTap(with: peer, input: field, hit: field))
        #expect(allowsEditorTap(with: peer, input: field, hit: hit))
        #expect(!allowsEditorTap(with: peer, input: area, hit: hit))
        #expect(!allowsEditorTap(with: peer, input: field, hit: area))
        content.addGestureRecognizer(peer)
        #expect(allowsEditorTap(with: peer, input: field, hit: hit))
        #expect(!allowsEditorTap(with: peer, input: field, hit: sibling))
        field.isUserInteractionEnabled = false
        #expect(!allowsEditorTap(with: peer, input: field, hit: hit))
    }

    @Test func leavesSelectionAndScrollingGesturesExclusive() {
        let area = UITextView()
        let tap = UITapGestureRecognizer()
        area.addGestureRecognizer(tap)
        #expect(allowsEditorTap(with: tap, input: area, hit: area))
        tap.numberOfTapsRequired = 2
        #expect(!allowsEditorTap(with: tap, input: area, hit: area))
        tap.numberOfTapsRequired = 1
        tap.numberOfTouchesRequired = 2
        #expect(!allowsEditorTap(with: tap, input: area, hit: area))
        let gestures: [UIGestureRecognizer] = [
            area.panGestureRecognizer, UISwipeGestureRecognizer(), UILongPressGestureRecognizer(),
            UIPinchGestureRecognizer(), UIRotationGestureRecognizer()
        ]
        for peer in gestures {
            if peer.view == nil { area.addGestureRecognizer(peer) }
            #expect(!allowsEditorTap(with: peer, input: area, hit: area))
        }
    }
}
#endif
