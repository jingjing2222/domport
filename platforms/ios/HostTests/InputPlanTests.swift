import Foundation
import Testing
@testable import Domport

struct PanIntentTests {
    @Test func localAxesCanDifferForTheSamePermittedDrag() {
        var gesture = PanIntent()
        #expect(gesture.permit(action: 3, local: CGPoint(x: -9, y: 1)) == true)
        #expect(gesture.permit(action: 12, local: CGPoint(x: 1, y: -9)) == true)
        #expect(gesture.permit(action: 31, local: CGPoint(x: 1, y: -9)) == true)
        #expect(gesture.axes(horizontal: false) == 12)
        #expect(gesture.axes(horizontal: true) == 3)
    }

    @Test func rotationDoesNotGrantADisallowedLocalDirection() {
        var gesture = PanIntent()
        #expect(gesture.permit(action: 12, local: CGPoint(x: -9, y: 1)) == false)
        #expect(gesture.permit(action: 1, local: CGPoint(x: 9, y: -1)) == false)
        #expect(gesture.permit(action: 4, local: CGPoint(x: -1, y: 9)) == false)
        #expect(gesture.permit(action: 8, local: CGPoint(x: -1, y: 9)) == true)
        #expect(gesture.permit(action: 1, local: CGPoint(x: -9, y: 1)) == true)
        #expect(gesture.permit(action: 0, local: CGPoint(x: -9, y: 1)) == false)
    }

    @Test func unrestrictedMotionPreservesBothAxesAndRejectsInvalidDirections() {
        var gesture = PanIntent()
        #expect(gesture.permit(action: 31, local: .zero) == false)
        #expect(gesture.permit(action: 31, local: CGPoint(x: CGFloat.infinity, y: 1)) == false)
        #expect(gesture.permit(action: 31, local: CGPoint(x: 1, y: CGFloat.nan)) == false)
        #expect(gesture.permit(action: 31, local: CGPoint(x: 4, y: 7)) == true)
        #expect(gesture.axes(horizontal: false) == 15)
        #expect(gesture.axes(horizontal: true) == 15)
    }
}

struct PanConstraintTests {
    private let start = CGPoint(x: 24, y: 14)
    private let diagonal = CGPoint(x: 79, y: 94)

    @Test func singleAxisPansPreserveTheOtherOffsetDuringMotionAndReversal() {
        let panY = PanConstraint(action: 12, flags: 15, anchor: start)
        #expect(panY.projected(diagonal) == CGPoint(x: 24, y: 94))
        #expect(panY.projected(.zero) == CGPoint(x: 24, y: 0))
        let panX = PanConstraint(action: 3, flags: 15, anchor: start)
        #expect(panX.projected(diagonal) == CGPoint(x: 79, y: 14))
        #expect(panX.projected(.zero) == CGPoint(x: 0, y: 14))
    }

    @Test func hiddenAxisRetainsTheLatestScriptOffsetEvenWithAutoTouchAction() {
        var hiddenX = PanConstraint(action: 31, flags: 11, anchor: start)
        #expect(hiddenX.projected(diagonal) == CGPoint(x: 24, y: 94))
        hiddenX.anchor = CGPoint(x: 37, y: 80)
        #expect(hiddenX.projected(.zero) == CGPoint(x: 37, y: 0))
        let hiddenY = PanConstraint(action: 31, flags: 7, anchor: start)
        #expect(hiddenY.projected(diagonal) == CGPoint(x: 79, y: 14))
        let both = PanConstraint(action: 31, flags: 15, anchor: start)
        #expect(both.projected(diagonal) == diagonal)
    }
}

struct InputPlanTests {
    private func record(_ x: Float, _ y: Float) -> Data {
        var bytes = Data("DPS2".utf8)
        func write<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { bytes.append(contentsOf: $0) }
        }
        write(UInt32(1))
        for value: UInt64 in [1, 2, 3, 4, 9, 0] { write(value) }
        write(UInt32(63))
        write(UInt32(31))
        for value: Float in [3, 4, 80, 62, 120, 100, -2, -3, 4, 5, -10, -9, 15, 18, x, y] {
            write(value.bitPattern)
        }
        return bytes
    }

    @Test func shortPanelsKeepContainmentWithoutAViewport() {
        func row(_ flags: UInt32, _ extent: CGFloat = 60) -> InputPlan.Row {
            InputPlan.Row(view: 2, owner: 0, flags: flags, action: 31, offset: .zero,
                          client: CGPoint(x: 60, y: 60), extent: CGPoint(x: extent, y: extent),
                          lower: .zero, upper: .zero, start: .zero, end: .zero, origin: .zero)
        }
        let short = row(15 | 1024)
        #expect(short.scrolls == false)
        #expect(short.route(horizontal: false, delta: -7, offset: .zero) == .contain)
        #expect(short.route(horizontal: true, delta: -7, offset: .zero) == .chain)
        #expect(row(512).route(horizontal: true, delta: 1, offset: .zero) == .outside)
        #expect(row(2 | 1024, 140).route(horizontal: false, delta: -7, offset: .zero) == .contain)
        let wide = row(15 | 512, 140)
        #expect(wide.route(horizontal: true, delta: -7, offset: .zero) == .scroll)
        #expect(wide.route(horizontal: true, delta: 7, offset: .zero) == .contain)
        let end = CGPoint(x: 80, y: 80)
        #expect(wide.route(horizontal: true, delta: -7, offset: end) == .contain)
        #expect(wide.route(horizontal: false, delta: 7, offset: end) == .scroll)
        #expect(wide.route(horizontal: false, delta: -7, offset: end) == .chain)
    }

    @Test func asymmetricInsetsDoNotChangeTheLogicalRange() throws {
        let plan = try InputPlan.decode(record(10, 6))
        let row = try #require(plan.rows[9])
        #expect(row.origin == CGPoint(x: 10, y: 6))
        #expect(row.client == CGPoint(x: 80, y: 62))
        #expect(row.offset == CGPoint(x: 3, y: 4))
        #expect(row.maxX == 40)
        #expect(row.maxY == 38)
    }

    @Test func badInsetsAndPartialPlansAreRejected() {
        var legacy = record(10, 6)
        legacy[3] = 0x31
        for bytes in [record(-1, 6), record(10, -1), record(.nan, 6),
                      Data(record(10, 6).prefix(120)), legacy] {
            #expect(throws: MountError.self) { try InputPlan.decode(bytes) }
        }
    }
}
