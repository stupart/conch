import type { AppPeers } from "./app-peer.ts";
import type { ChiefRouter } from "./chief-route.ts";
import type { ConnectionPeer } from "./socket-ownership.ts";

export type UserRouteRequest =
  | { kind: "chief-route-cancel" | "chief-route-take-back"; item: string; to: string; phoneProof?: string }
  | { kind: "chief-item-approve"; item: string; review: string; phoneProof?: string };

/** Only ids cross this boundary; a caller cannot supply any words or other routing options. */
export function decodeUserRouteRequest(value: unknown): UserRouteRequest | { error: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (body.kind !== "chief-route-cancel" && body.kind !== "chief-route-take-back" && body.kind !== "chief-item-approve") return null;
  if (Object.keys(body).some((key) => !(body.kind === "chief-item-approve" ? ["kind", "item", "review", "phoneProof"] : ["kind", "item", "to", "phoneProof"]).includes(key))
    || typeof body.item !== "string" || !/^[A-Za-z0-9._-]{1,80}$/.test(body.item)
    || (body.kind === "chief-item-approve" && (typeof body.review !== "string" || !/^[0-9a-f-]{36}$/.test(body.review)))
    || (body.kind !== "chief-item-approve" && (typeof body.to !== "string" || !body.to || body.to.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(body.to)))
    || (body.phoneProof !== undefined && typeof body.phoneProof !== "string")) {
    return { error: "A route action needs only an item and its current destination." };
  }
  return body as unknown as UserRouteRequest;
}

/**
 * An app identity or the daemon's own phone stamp is required, never a session's claim. The stamp counts only on a
 * connection this process opened, as its phone forwarder does (daemon.ts `forwardControl`): the stamp is one secret for
 * the daemon's life, the same as on a phone's send, so one read off a connection is no use from any other process.
 */
export function userRouteControl(deps: {
  peers: Pick<AppPeers, "refusal">;
  phoneProof: string;
  router: Pick<ChiefRouter, "userCancel" | "userTakeBack" | "userApprove">;
  checkMs?: number;
  /** This daemon's pid. */
  pid?: number;
}): (request: UserRouteRequest, peer: ConnectionPeer | null) => Promise<Record<string, unknown>> {
  return async (request, peer) => {
    const forwarded = request.phoneProof === deps.phoneProof && peer !== null && peer.pid === (deps.pid ?? process.pid);
    if (!forwarded) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), deps.checkMs ?? 2_000); });
      const refusal = await Promise.race([deps.peers.refusal(peer), late]).finally(() => clearTimeout(timer));
      if (refusal) return { kind: "chief-route-error", code: "unauthorized", error: refusal === "late" ? "Could not verify the Mac app in time. Try again." : refusal };
    }
    const result = request.kind === "chief-item-approve" ? await deps.router.userApprove(request.item, request.review) : request.kind === "chief-route-cancel"
      ? deps.router.userCancel(request.item, request.to)
      : await deps.router.userTakeBack(request.item, request.to);
    if (result.kind === "chief-route-error") return result;
    if (result.kind === "chief-inbox-error") return { ...result, kind: "chief-route-error", code: "refused" };
    return { ...result, kind: "chief-route-ok" };
  };
}
