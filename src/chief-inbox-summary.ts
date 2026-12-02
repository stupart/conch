import type { ChiefInbox, InboxItem, ItemSource, ItemStatus, LinkKind } from "./chief-inbox.ts";
import type { SidebarGroups } from "./sidebar-groups.ts";

/** Only information the apps may read without proving which process asked. Never an item or note's text. */
export interface PublishedChiefInboxItem {
  id: string;
  at: number;
  statusAt?: number;
  source: ItemSource;
  unconfirmed?: true;
  status: ItemStatus | "pending" | "routing" | "waiting" | "held";
  owner?: { sessionId: string; projectTeam?: { id: string; name?: string } };
  pending?: PublishedChiefPending;
  held?: { to: string; why: string; uncertain?: true };
  /** The chief's reason, explicitly an agent's words. */
  routeWhy?: string;
  links: Array<{ kind: LinkKind; ref: string }>;
  noteCount: number;
  notTold?: { to: string; why: string };
}

export interface PublishedChiefPending {
  to: string;
  why: string;
  state: "pending" | "routing" | "waiting";
  /** A deadline is only present when a timer is actually running. */
  dueAt?: number;
  inSeconds?: number;
  waitingWhy?: string;
}

export interface PublishedChiefInbox { items: PublishedChiefInboxItem[]; more: number }

// The whole state is also sent to the phone. Bound both the count and the UTF-8 size; never cut a link in half.
export const CHIEF_SUMMARY_LIMITS = { items: 100, recentClosed: 20, bytes: 128 * 1024 } as const;

/** A whitelist projection over verified items, in priority order, with an honest count of everything left out. */
export function publishedChiefInbox(
  inbox: ChiefInbox,
  layout: SidebarGroups,
  pendingOf: (id: string) => PublishedChiefPending | undefined = () => undefined,
): PublishedChiefInbox {
  const isOpen = (item: InboxItem) => item.status !== "done" && item.status !== "dropped";
  const open = inbox.items.filter(isOpen).map((item) => ({ item, pending: pendingOf(item.id) }));
  const priority = ({ item, pending }: typeof open[number]) =>
    item.status === "needs-you" || (item.held && !pending) ? 0 : 1;
  open.sort((a, b) => priority(a) - priority(b) || b.item.at - a.item.at || a.item.id.localeCompare(b.item.id));
  const closed = inbox.items.filter((item) => !isOpen(item))
    .sort((a, b) => (b.statusAt ?? b.at) - (a.statusAt ?? a.at) || a.id.localeCompare(b.id))
    .slice(0, CHIEF_SUMMARY_LIMITS.recentClosed).map((item) => ({ item, pending: undefined }));
  const items: PublishedChiefInboxItem[] = [];
  let bytes = 2;
  for (const { item, pending } of [...open, ...closed]) {
    const group = item.owner?.group;
    const name = group ? layout.groups.find((one) => one.id === group)?.name : undefined;
    const status = pending?.state ?? (isOpen(item) && item.held ? "held" : item.status);
    // An older hold has no reason for that attempt: the last successful route may have been to someone else.
    const routeWhy = pending ? pending.why : isOpen(item) && item.held ? item.held.routeWhy : item.route?.why;
    const summary: PublishedChiefInboxItem = {
      id: item.id, at: item.at, source: item.source, status,
      ...(item.statusAt !== undefined ? { statusAt: item.statusAt } : {}),
      ...(item.unconfirmed ? { unconfirmed: true as const } : {}),
      ...(item.owner ? { owner: { sessionId: item.owner.sessionId, ...(group ? { projectTeam: { id: group, ...(name ? { name } : {}) } } : {}) } } : {}),
      ...(pending ? { pending: {
        to: pending.to, why: pending.why, state: pending.state,
        ...(pending.dueAt !== undefined ? { dueAt: pending.dueAt } : {}),
        ...(pending.inSeconds !== undefined ? { inSeconds: pending.inSeconds } : {}),
        ...(pending.waitingWhy !== undefined ? { waitingWhy: pending.waitingWhy } : {}),
      } } : {}),
      ...(!pending && isOpen(item) && item.held ? { held: { to: item.held.to, why: item.held.why, ...(item.held.uncertain ? { uncertain: true as const } : {}) } } : {}),
      ...(routeWhy ? { routeWhy } : {}),
      links: item.links.map(({ kind, ref }) => ({ kind, ref })),
      noteCount: item.notes?.length ?? 0,
      ...(item.notTold ? { notTold: { to: item.notTold.to, why: item.notTold.why } } : {}),
    };
    const size = Buffer.byteLength(JSON.stringify(summary)) + 1;
    if (items.length >= CHIEF_SUMMARY_LIMITS.items || bytes + size > CHIEF_SUMMARY_LIMITS.bytes) continue;
    items.push(summary);
    bytes += size;
  }
  return { items, more: inbox.items.length - items.length };
}
