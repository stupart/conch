import ConchDesign
import SwiftUI

/// A small route strip in the chief's conversation; no inbox words travel in its controls.
struct ChiefRouteStrip: View {
    @ObservedObject var bridge: BridgeClient
    let sessionId: String

    var body: some View {
        if let state = bridge.state, state.features?.chiefRouteCancel == 1,
           let chief = state.chief,
           ChiefInboxPresentation.uniqueSession(chief.sessionId, among: state.rows.map(\.id)) == sessionId,
           let inbox = state.chiefInbox, let macTime = state.phoneNow, let receivedAt = bridge.routeClockReceivedAt {
            TimelineView(.periodic(from: .now, by: 1)) { timeline in
                let now = ChiefInboxPresentation.macNow(localNow: timeline.date, macAtReceipt: macTime, receivedAt: receivedAt)
                let active = inbox.items.filter { ChiefInboxPresentation.routeControl($0, now: now) != nil || $0.notTold != nil }
                if !active.isEmpty {
                    let rows = VStack(alignment: .leading, spacing: 8) {
                        ForEach(active) { item in
                            if let control = ChiefInboxPresentation.routeControl(item, now: now) {
                                let key = ChiefInboxPresentation.uniqueSession(control.to, among: state.rows.map(\.id))
                                let label = state.rows.first(where: { $0.id == key })?.label ?? control.to
                                ChiefRouteActionView(item: item, now: now, destination: label) { kind, id, to in
                                    await bridge.userRouteAction(kind, item: id, to: to)
                                }
                            }
                            if let notTold = item.notTold {
                                Text("\(item.id) · \(notTold.to) was not told it was taken back: \(notTold.why)")
                                    .font(.caption).foregroundStyle(Palette.needs)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Group {
                        if active.count > 2 { ScrollView(.vertical) { rows }.frame(height: 120) }
                        else { rows }
                    }.padding(.horizontal, 20).padding(.vertical, 8).background(Palette.raised)
                }
            }
        }
    }
}
