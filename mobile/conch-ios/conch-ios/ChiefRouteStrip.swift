import ConchDesign
import SwiftUI

/// What the route strip reads from the published state, decoded on its own (`PublishedState.chiefRoutes`): the chief's
/// inbox, and the Mac's clock as the bridge sent the frame (`phoneNow`), which the countdown is corrected by.
struct ChiefRoutesState: Decodable, Equatable {
    var inbox: PublishedChiefInbox?
    var macNow: Double?

    private enum CodingKeys: String, CodingKey { case chiefInbox, phoneNow }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        inbox = try? c.decodeIfPresent(PublishedChiefInbox.self, forKey: .chiefInbox)
        macNow = try? c.decodeIfPresent(Double.self, forKey: .phoneNow)
    }
}

/// A small route strip in the chief's conversation; no inbox words travel in its controls.
struct ChiefRouteStrip: View {
    @ObservedObject var bridge: BridgeClient
    let sessionId: String

    var body: some View {
        if let state = bridge.state, state.features?.chiefRouteCancel == 1,
           let chief = state.chief,
           ChiefInboxPresentation.uniqueSession(chief.sessionId, among: state.rows.map(\.id)) == sessionId,
           let inbox = state.chiefRoutes?.inbox, let macTime = state.chiefRoutes?.macNow, let receivedAt = bridge.routeClockReceivedAt {
            TimelineView(.periodic(from: .now, by: 1)) { timeline in
                let now = ChiefInboxPresentation.macNow(localNow: timeline.date, macAtReceipt: macTime, receivedAt: receivedAt)
                let active = inbox.items.filter { $0.status != "done" && $0.status != "dropped" }
                if !active.isEmpty {
                    let rows = VStack(alignment: .leading, spacing: 8) {
                        ForEach(active) { item in
                            if ChiefInboxPresentation.routeControl(item, now: now) == nil {
                                Text("\(item.id) · \(ChiefInboxPresentation.status(item, now: now))")
                                    .font(.caption).foregroundStyle(Palette.needs)
                                if let note = item.reviewNote { Text("Chief's review: \(note)").font(.caption) }
                                ForEach(Array(item.links.enumerated()), id: \.offset) { _, link in
                                    Text("\(link.kind.uppercased()) · \(link.ref)").font(.caption).textSelection(.enabled)
                                }
                                if state.features?.chiefItemApprove == 1 {
                                    ChiefItemApproveView(item: item) { await bridge.approveChiefItem($0, review: $1) }
                                }
                            }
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
